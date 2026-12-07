import http from 'http';

import { apply as chronicleWrite } from '../chronicle-writer.js';
import { recordChronicleAccessDenied, recordChronicleActorOverridden } from '../host/access-denied.js';
import { authorizeContainerWrite, containerWriteActor, CHRONICLE_COMPILER_GROUP_ID } from '../db/access-policy.js';
import { checkAssistantSessionRequest } from '../host/check-assistant-session.js';
import type { ChronicleApplyResult } from '../db/types.js';
import { resolveWriteArgv } from '../db/write-contract.js';
import { statusForResult } from './read-routes.js';

const COMPILER_CLAIM_SESSION_SLOTS: Readonly<Record<string, number>> = {
  'add-statements': 2,
  'mark-fragment-nothing-to-record': 2,
  'add-compiler-run': 8,
};

export interface ChronicleWriteIdentity {
  agentGroupId: string;
  sessionId: string;
}
export type ResolveBearerIdentity = (bearer: string) => ChronicleWriteIdentity | null;
export type ChronicleWriter = (input: { op: string; argv: string[]; actor: string }) => Promise<ChronicleApplyResult>;

export const CHRONICLE_WRITE_PATH = '/chronicle/write';

interface Parsed {
  ok: true;
  value: { op: string; argv: string[]; fields?: Record<string, unknown>; actor: string | null };
}
interface ParseFail {
  ok: false;
  reason: string;
}

export function fieldsObject(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

function quotedAnswers(rawView: string | undefined): string[] {
  try {
    const view = JSON.parse(rawView ?? '') as { blocks?: unknown };
    const out: string[] = [];
    for (const b of Array.isArray(view.blocks) ? view.blocks : [])
      for (const o of Array.isArray((b as { options?: unknown })?.options)
        ? (b as { options: unknown[] }).options
        : []) {
        const answer = (o as { answer?: unknown })?.answer;
        if (typeof answer === 'string' && answer.trim()) out.push(answer.trim());
      }
    return out;
  } catch {
    return [];
  }
}

export function unsaidAnswer(rawView: string | undefined, said: readonly string[]): string | undefined {
  return quotedAnswers(rawView).find((q) => !said.some((t) => t.includes(q)));
}

function parseBody(raw: unknown): Parsed | ParseFail {
  if (raw === null || typeof raw !== 'object') return { ok: false, reason: 'body-not-object' };
  const obj = { ...(raw as Record<string, unknown>) };
  if (obj.fields !== undefined) obj.fields = fieldsObject(obj.fields);
  if (typeof obj.op !== 'string' || obj.op.length === 0) return { ok: false, reason: 'missing-op' };
  const argv = obj.argv === undefined ? [] : obj.argv;
  if (!Array.isArray(argv) || !argv.every((a) => typeof a === 'string')) {
    return { ok: false, reason: 'argv-must-be-string-array' };
  }
  if (
    obj.fields !== undefined &&
    (obj.fields === null || typeof obj.fields !== 'object' || Array.isArray(obj.fields))
  ) {
    return { ok: false, reason: 'fields-must-be-object' };
  }
  const actor = typeof obj.actor === 'string' && obj.actor.length > 0 ? obj.actor : null;
  const fields = obj.fields as Record<string, unknown> | undefined;
  return { ok: true, value: { op: obj.op, argv: argv as string[], ...(fields ? { fields } : {}), actor } };
}

function extractBearer(req: http.IncomingMessage): string | null {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim() || null;
  const xApiKey = req.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.length > 0) return xApiKey;
  return null;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export interface ChronicleWriteHandlerDeps {
  resolveBearerIdentity: ResolveBearerIdentity;
  writer?: ChronicleWriter;
  resolveModel?: (sessionId: string) => string;
  afterAssistantView?: (requestId: number) => void;
  assistantUserTexts?: (sessionId: string) => readonly string[];
}

export function createChronicleAgentWriteHandler(deps: ChronicleWriteHandlerDeps): http.RequestListener {
  const writer = deps.writer ?? chronicleWrite;
  return (req, res) => {
    handle(req, res, deps.resolveBearerIdentity, writer, deps.resolveModel ?? (() => ''), deps).catch((err) => {
      try {
        endJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'CHRONICLE_WRITE_INTERNAL',
        });
      } catch {}
    });
  };
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  resolveBearerIdentity: ResolveBearerIdentity,
  writer: ChronicleWriter,
  resolveModel: (sessionId: string) => string,
  deps: ChronicleWriteHandlerDeps,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method !== 'POST' || url.pathname !== CHRONICLE_WRITE_PATH) {
    endJson(res, 404, { ok: false, error: 'not-found', code: 'CHRONICLE_WRITE_BAD_ROUTE' });
    return;
  }
  const bearer = extractBearer(req);
  const identity = bearer ? resolveBearerIdentity(bearer) : null;
  if (!identity) {
    endJson(res, 401, { ok: false, error: 'unauthorized', code: 'CHRONICLE_WRITE_UNAUTHORIZED' });
    return;
  }
  const raw = await readBody(req);
  let parsedRaw: unknown;
  try {
    parsedRaw = raw.length === 0 ? null : JSON.parse(raw);
  } catch (err) {
    endJson(res, 400, {
      ok: false,
      error: `body-json-parse: ${err instanceof Error ? err.message : String(err)}`,
      code: 'CHRONICLE_WRITE_BAD_BODY',
    });
    return;
  }
  const parsed = parseBody(parsedRaw);
  if (!parsed.ok) {
    endJson(res, 400, { ok: false, error: parsed.reason, code: 'CHRONICLE_WRITE_BAD_BODY' });
    return;
  }
  const decision = authorizeContainerWrite({
    op: parsed.value.op,
    agentGroupId: identity.agentGroupId,
    route: 'bridge',
  });
  if (!decision.ok) {
    recordChronicleAccessDenied({
      agentGroupId: identity.agentGroupId,
      sessionId: identity.sessionId,
      route: 'bridge-write',
      op: parsed.value.op,
      reason: decision.reason,
    });
    endJson(res, 403, { ok: false, error: decision.reason, code: 'CHRONICLE_WRITE_FORBIDDEN' });
    return;
  }
  const { actor, overridden } = containerWriteActor({
    op: parsed.value.op,
    agentGroupId: identity.agentGroupId,
    claimed: parsed.value.actor,
  });
  let argv: string[];
  try {
    argv = resolveWriteArgv(parsed.value.op, parsed.value.argv, parsed.value.fields);
  } catch (err) {
    endJson(res, 400, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: 'CHRONICLE_INVALID_INPUT',
    });
    return;
  }
  const assistantRequest = checkAssistantSessionRequest(identity.sessionId);
  const proposesView = parsed.value.op === 'propose-check-view';
  const viewRefusal =
    proposesView && assistantRequest === null
      ? 'propose-check-view is open only to a check assistant session'
      : proposesView && Number(argv[0]) !== assistantRequest
        ? `this check assistant session works on request #${assistantRequest} only`
        : null;
  if (viewRefusal) {
    recordChronicleAccessDenied({
      agentGroupId: identity.agentGroupId,
      sessionId: identity.sessionId,
      route: 'bridge-write',
      op: parsed.value.op,
      reason: viewRefusal,
    });
    endJson(res, 403, { ok: false, error: viewRefusal, code: 'CHRONICLE_WRITE_FORBIDDEN' });
    return;
  }
  if (proposesView && assistantRequest !== null) {
    const said = deps.assistantUserTexts?.(identity.sessionId) ?? [];
    const unsaid = unsaidAnswer(argv[1], said);
    if (unsaid !== undefined) {
      const reason = `an option's answer must quote what the user said in this conversation: ${unsaid.slice(0, 60)}`;
      recordChronicleAccessDenied({
        agentGroupId: identity.agentGroupId,
        sessionId: identity.sessionId,
        route: 'bridge-write',
        op: parsed.value.op,
        reason,
      });
      endJson(res, 403, { ok: false, error: reason, code: 'CHRONICLE_WRITE_FORBIDDEN' });
      return;
    }
  }
  if (parsed.value.op === 'set-entity-summary') {
    argv = [...argv];
    while (argv.length < 3) argv.push('');
    argv[3] = identity.sessionId;
    argv[4] = resolveModel(identity.sessionId);
  }
  const claimSessionSlot = COMPILER_CLAIM_SESSION_SLOTS[parsed.value.op];
  if (claimSessionSlot !== undefined) {
    argv = [...argv];
    while (argv.length < claimSessionSlot) argv.push('');
    argv[claimSessionSlot] = identity.agentGroupId === CHRONICLE_COMPILER_GROUP_ID ? identity.sessionId : '';
  }
  if (parsed.value.op === 'add-clarification-request') {
    argv = [...argv];
    while (argv.length < 9) argv.push('');
    argv[9] = identity.sessionId;
  }
  if (proposesView) {
    argv = [...argv];
    while (argv.length < 2) argv.push('');
    argv[2] = identity.sessionId;
    argv[3] = assistantRequest !== null ? 'assistant' : '';
  }
  if (parsed.value.op === 'resolve-clarification-request') {
    argv = [...argv];
    while (argv.length < 4) argv.push('');
    argv[4] = identity.sessionId;
  }
  const result = await writer({ op: parsed.value.op, argv, actor });
  if (result.ok && proposesView && assistantRequest !== null) deps.afterAssistantView?.(assistantRequest);
  if (overridden !== null && result.ok) {
    recordChronicleActorOverridden({
      agentGroupId: identity.agentGroupId,
      sessionId: identity.sessionId,
      route: 'bridge-write',
      op: parsed.value.op,
      claimedActor: overridden,
      actor,
    });
  }
  endJson(res, statusForResult(result), result);
}
