import http from 'node:http';

import { capabilityUnavailableMessage } from '../../shared/contracts/shared/capabilities.js';
import { isCapabilityAvailable, recordCapabilityUnavailable } from '../../shared/capabilities.js';
import { recordAuditEvent } from '../../shared/db/audit-events.js';
import { consumeGrant, createGrant, getGrant } from './browser-gateway-grants.js';
import { getSession } from '../../shared/db/sessions.js';
import { requestApproval as defaultRequestApproval } from '../../core/approvals/primitive.js';
import { executeBrowserGatewayCommand } from './executor.js';
import { isL2BrowserReadCommand, isWriteCommand, resolveBrowserGatewayPolicy } from './policy.js';
import { shapeBrowserGatewayOutput } from './shape.js';
import type {
  BrowserGatewayError,
  BrowserGatewayErrorCode,
  BrowserGatewayExecutorInput,
  BrowserGatewayExecutorResult,
  BrowserGatewayPolicy,
  BrowserGatewayRequest,
  BrowserGatewayResponse,
} from './types.js';
import type { ContainerBearerIdentity } from '../../shared/types.js';

const FOREGROUND_GRANT_TTL_MS = 15 * 60 * 1000;

export interface BrowserGatewayHttpDeps {
  execute?: (input: BrowserGatewayExecutorInput) => Promise<BrowserGatewayExecutorResult>;
  requestApproval?: (opts: Parameters<typeof defaultRequestApproval>[0]) => Promise<void>;
  resolveBearerIdentity: (bearer: string) => ContainerBearerIdentity | null;
}

export function fixedBearerResolverForTest(
  identity: ContainerBearerIdentity,
): NonNullable<BrowserGatewayHttpDeps['resolveBearerIdentity']> {
  return () => identity;
}

export function createBrowserGatewayHttpHandler(deps: BrowserGatewayHttpDeps): http.RequestListener {
  const execute = deps.execute ?? executeBrowserGatewayCommand;
  const requestApproval = deps.requestApproval ?? defaultRequestApproval;
  const resolveBearerIdentity = deps.resolveBearerIdentity;
  return (req, res) => {
    void handle(req, res, execute, requestApproval, resolveBearerIdentity).catch((err) => {
      endJson(res, 500, errorResponse('CLI_FAILED', err instanceof Error ? err.message : String(err), true));
    });
  };
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  execute: NonNullable<BrowserGatewayHttpDeps['execute']>,
  requestApproval: NonNullable<BrowserGatewayHttpDeps['requestApproval']>,
  resolveBearerIdentity: BrowserGatewayHttpDeps['resolveBearerIdentity'],
): Promise<void> {
  if (!req.url) {
    endJson(res, 400, errorResponse('CLI_FAILED', 'missing url', false));
    return;
  }
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname !== '/browser-gateway/run') {
    endJson(res, 404, errorResponse('CLI_FAILED', 'not found', false));
    return;
  }
  if (req.method !== 'POST') {
    endJson(res, 405, errorResponse('CLI_FAILED', 'method not allowed', false));
    return;
  }

  const body = await readJson(req);
  if (!body || typeof body.site !== 'string' || typeof body.command !== 'string') {
    endJson(res, 400, errorResponse('CLI_FAILED', 'site and command are required', false));
    return;
  }

  const bearer = extractBearerToken(req.headers.authorization);
  if (!bearer) {
    endJson(res, 401, errorResponse('CLI_FAILED', 'missing bearer token', false));
    return;
  }
  const bearerIdentity = resolveBearerIdentity(bearer);
  if (!bearerIdentity) {
    endJson(res, 401, errorResponse('CLI_FAILED', 'unknown bearer token', false));
    return;
  }

  body.agent_group_id = bearerIdentity.agentGroupId;
  body.session_id = bearerIdentity.sessionId;

  const missingCapability = !isCapabilityAvailable('browser')
    ? 'browser'
    : body.site === 'twitter' && !isCapabilityAvailable('x_scrape')
      ? 'x_scrape'
      : null;
  if (missingCapability) {
    const message = capabilityUnavailableMessage(missingCapability);
    recordCapabilityUnavailable(missingCapability, {
      entryPoint: 'browser-gateway.run',
      operation: `${body.site}/${body.command}`,
      agentGroupId: body.agent_group_id,
      sessionId: body.session_id,
    });
    recordGatewayAudit(
      { body, policy: null, foregroundRequested: false, foregroundAllowed: false },
      'failed',
      message,
      { errorCode: 'CAPABILITY_UNAVAILABLE' },
    );
    endJson(res, httpStatusFor('CAPABILITY_UNAVAILABLE'), errorResponse('CAPABILITY_UNAVAILABLE', message, false));
    return;
  }

  const args = isPlainObject(body.args) ? body.args : {};

  if (isWriteCommand(body.site, body.command)) {
    recordGatewayAudit(
      { body, policy: null, foregroundRequested: false, foregroundAllowed: false },
      'failed',
      'write action blocked',
      { errorCode: 'WRITE_ACTION_BLOCKED' },
    );
    endJson(
      res,
      403,
      errorResponse(
        'WRITE_ACTION_BLOCKED',
        `Write actions for ${body.site}/${body.command} are disabled in v1.`,
        false,
      ),
    );
    return;
  }

  const policy = resolveBrowserGatewayPolicy({ site: body.site, command: body.command });
  if (!policy) {
    recordGatewayAudit(
      { body, policy: null, foregroundRequested: false, foregroundAllowed: false },
      'failed',
      'command not allowed',
      { errorCode: 'COMMAND_NOT_ALLOWED' },
    );
    endJson(res, 403, errorResponse('COMMAND_NOT_ALLOWED', 'Command is not allowlisted for browser gateway.', false));
    return;
  }

  if (policy.riskLevel === 'browser_read' && isL2BrowserReadCommand(policy.site, policy.command)) {
    const urlArg = typeof args.url === 'string' ? args.url : null;
    if (!urlArg || !/^https?:\/\//.test(urlArg)) {
      recordGatewayAudit(
        { body, policy, foregroundRequested: false, foregroundAllowed: false },
        'failed',
        'l2 default deny: missing or non-http url',
        { errorCode: 'COMMAND_NOT_ALLOWED' },
      );
      endJson(
        res,
        403,
        errorResponse('COMMAND_NOT_ALLOWED', 'Level-2 browser-read commands require an explicit http(s) url.', false),
      );
      return;
    }
  }

  const foregroundRequested = typeof body.foreground_token === 'string' && body.foreground_token.length > 0;
  let foregroundAllowed = false;
  if (foregroundRequested) {
    const grant = getGrant(body.foreground_token!);
    const expectedAgentGroup = body.agent_group_id ?? grant?.agent_group_id ?? null;
    if (
      !grant ||
      grant.agent_group_id !== expectedAgentGroup ||
      grant.site !== policy.site ||
      grant.command !== policy.command
    ) {
      recordGatewayAudit(
        { body, policy, foregroundRequested, foregroundAllowed },
        'failed',
        'foreground token mismatch',
        { errorCode: 'COMMAND_NOT_ALLOWED' },
      );
      endJson(
        res,
        403,
        errorResponse('COMMAND_NOT_ALLOWED', 'Foreground token does not match this site/command.', false),
      );
      return;
    }
    if (!consumeGrant(grant.token)) {
      recordGatewayAudit(
        { body, policy, foregroundRequested, foregroundAllowed },
        'failed',
        'foreground token not consumable',
        { errorCode: 'COMMAND_NOT_ALLOWED' },
      );
      endJson(
        res,
        403,
        errorResponse('COMMAND_NOT_ALLOWED', 'Foreground token is not approved, already consumed, or expired.', false),
      );
      return;
    }
    foregroundAllowed = true;
  }

  const started = Date.now();
  const result = await execute({ policy, args, foreground: foregroundAllowed });

  if (result.ok) {
    const shaped = shapeBrowserGatewayOutput({
      policy,
      source: result.source,
      argsSummary: args,
      stdout: result.stdout,
      foreground: foregroundAllowed,
    });
    recordGatewayAudit(
      { body, policy, foregroundRequested, foregroundAllowed },
      'succeeded',
      'browser gateway command succeeded',
      {
        durationMs: Date.now() - started,
        itemCount: shaped.items?.length ?? 0,
        charCount: JSON.stringify(shaped).length,
        source: result.source,
      },
    );
    endJson(res, 200, shaped);
    return;
  }

  if (result.error.code === 'NEEDS_FOREGROUND_APPROVAL' && !foregroundAllowed) {
    const grant = createGrant({
      agent_group_id: body.agent_group_id ?? 'unknown-agent',
      session_id: body.session_id ?? null,
      site: policy.site,
      command: policy.command,
      args_json: JSON.stringify(args),
      ttl_ms: FOREGROUND_GRANT_TTL_MS,
    });

    if (body.session_id) {
      const session = getSession(body.session_id);
      if (session) {
        try {
          await requestApproval({
            session,
            agentName: session.agent_group_id,
            action: 'browser_gateway_foreground',
            payload: {
              token: grant.token,
              site: policy.site,
              command: policy.command,
              args_summary: redactArgsForApproval(args),
            },
            title: `Allow foreground browser for ${policy.site}/${policy.command}?`,
            question: `Agent ${session.agent_group_id} is requesting foreground Chrome control to complete ${policy.site}/${policy.command}. This will focus your browser window. Approve only if you expect this.`,
          });
        } catch (err) {
          recordGatewayAudit(
            { body, policy, foregroundRequested, foregroundAllowed: false },
            'failed',
            `approval request failed: ${err instanceof Error ? err.message : String(err)}`,
            {
              durationMs: Date.now() - started,
              errorCode: 'NEEDS_FOREGROUND_APPROVAL',
              grantToken: grant.token,
            },
          );
        }
      }
    }

    recordGatewayAudit(
      { body, policy, foregroundRequested, foregroundAllowed: false },
      'failed',
      'foreground approval requested',
      {
        durationMs: Date.now() - started,
        errorCode: 'NEEDS_FOREGROUND_APPROVAL',
        grantToken: grant.token,
      },
    );
    endJson(res, 409, {
      ok: false,
      error: {
        code: 'NEEDS_FOREGROUND_APPROVAL' as const,
        message: result.error.message,
        user_action:
          result.error.user_action ??
          'Foreground approval requested. Retry with the approval_token after the admin approves.',
        approval_token: grant.token,
        retryable: true,
      },
    });
    return;
  }

  recordGatewayAudit({ body, policy, foregroundRequested, foregroundAllowed }, 'failed', result.error.message, {
    durationMs: Date.now() - started,
    errorCode: result.error.code,
    source: result.source,
  });
  endJson(res, httpStatusFor(result.error.code), { ok: false, error: result.error });
}

function extractBearerToken(authorization: string | string[] | undefined): string | null {
  if (Array.isArray(authorization)) return null;
  if (!authorization) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (!match) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

async function readJson(req: http.IncomingMessage): Promise<BrowserGatewayRequest | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as BrowserGatewayRequest) : null;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function httpStatusFor(code: BrowserGatewayErrorCode): number {
  switch (code) {
    case 'COMMAND_NOT_ALLOWED':
    case 'WRITE_ACTION_BLOCKED':
      return 403;
    case 'AUTH_REQUIRED':
      return 401;
    case 'NEEDS_FOREGROUND_APPROVAL':
      return 409;
    case 'RATE_LIMITED':
      return 429;
    case 'CAPABILITY_UNAVAILABLE':
      return 501;
    case 'BROWSER_BRIDGE_UNAVAILABLE':
    case 'SITE_CHANGED':
      return 502;
    case 'CLI_NOT_INSTALLED':
    case 'OUTPUT_TRUNCATED':
    case 'CLI_FAILED':
    default:
      return 500;
  }
}

function recordGatewayAudit(
  ctx: {
    body: BrowserGatewayRequest;
    policy: BrowserGatewayPolicy | null;
    foregroundRequested: boolean;
    foregroundAllowed: boolean;
  },
  status: 'succeeded' | 'failed',
  summary: string,
  metadata: Record<string, unknown>,
): void {
  recordAuditEvent({
    actorKind: 'agent',
    actorId: ctx.body.agent_group_id ?? 'unknown-agent',
    action: 'browser_gateway_command',
    status,
    targetKind: 'browser_gateway',
    targetId: ctx.policy ? `${ctx.policy.site}/${ctx.policy.command}` : `${ctx.body.site}/${ctx.body.command}`,
    sessionId: ctx.body.session_id ?? null,
    agentGroupId: ctx.body.agent_group_id ?? null,
    summary,
    metadata: {
      site: ctx.body.site,
      command: ctx.body.command,
      riskLevel: ctx.policy?.riskLevel ?? null,
      used_login_state: ctx.policy?.loginRequired ?? false,
      foreground_requested: ctx.foregroundRequested,
      foreground_allowed: ctx.foregroundAllowed,
      ...metadata,
    },
  });
}

function redactArgsForApproval(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (/cookie|token|password|secret|authorization/i.test(key)) continue;
    if (typeof value === 'string' && value.length > 200) out[key] = `${value.slice(0, 200)}…`;
    else out[key] = value;
  }
  return out;
}

function errorResponse(code: BrowserGatewayError['code'], message: string, retryable: boolean): BrowserGatewayResponse {
  return { ok: false, error: { code, message, retryable } };
}

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
