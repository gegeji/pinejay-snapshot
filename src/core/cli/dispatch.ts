import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getSession } from '../../shared/db/sessions.js';
import { getApprovalHandler, requestApproval } from '../approvals/primitive.js';
import { redactValue } from '../../shared/contracts/shared/secret-redact.js';
import { CliCommandError } from '../../shared/contracts/cli-resource.js';
import type { CallerContext, ErrorCode, RequestFrame, ResponseFrame } from '../../shared/contracts/shared/ncl-frame.js';
import { normalizeArgs } from './crud.js';
import { getResource, lookup } from './registry.js';

export const CLI_COMMAND_APPROVAL_ACTION = 'cli_command';

type DispatchOptions = {
  approved?: boolean;
};

const CONVERSATION_BASE_ARGS = new Set(['id', 'agent_group_id', 'group', 'help']);

export async function dispatch(
  req: RequestFrame,
  ctx: CallerContext,
  opts: DispatchOptions = {},
): Promise<ResponseFrame> {
  req = { ...req, args: normalizeArgs(req.args) };

  let cmd = lookup(req.command);

  if (!cmd) {
    const parts = req.command.split('-');
    for (let i = parts.length - 1; i > 0; i--) {
      const shortened = parts.slice(0, i).join('-');
      const fallback = lookup(shortened);
      if (fallback) {
        const tail = parts.slice(i).join('-');
        cmd = fallback;
        req = { ...req, command: shortened, args: { ...req.args, id: req.args.id ?? tail } };
        break;
      }
    }
  }

  if (!cmd) {
    return err(req.id, 'unknown-command', `no command "${req.command}"`);
  }

  if (ctx.caller === 'agent') {
    const cliScope = getGroupConfig(ctx.agentGroupId)?.cliScope ?? 'group';

    if (cliScope === 'disabled') {
      return err(req.id, 'forbidden', 'CLI access is disabled for this agent group.');
    }

    if (cliScope === 'group') {
      const def = cmd.resource ? getResource(cmd.resource) : undefined;
      const scope = def?.agentScope;
      const verb = def && cmd.name.startsWith(`${def.plural}-`) ? cmd.name.slice(def.plural.length + 1) : undefined;
      const conversationVerb =
        verb !== undefined && scope?.conversation && Object.hasOwn(scope.conversation.verbs, verb)
          ? scope.conversation.verbs[verb]
          : undefined;

      if (cmd.resource && !scope?.group && !conversationVerb) {
        return err(req.id, 'forbidden', `CLI access is scoped to this agent group. Cannot access "${cmd.resource}".`);
      }

      const groupArgs = ['agent_group_id', 'group'] as const;
      for (const key of groupArgs) {
        if (req.args[key] && req.args[key] !== ctx.agentGroupId) {
          return err(req.id, 'forbidden', 'CLI access is scoped to this agent group.');
        }
      }
      const idIsAgentGroup = scope?.group?.idIsAgentGroup === true;
      if (idIsAgentGroup && req.args.id && req.args.id !== ctx.agentGroupId) {
        return err(req.id, 'forbidden', 'CLI access is scoped to this agent group.');
      }

      if (req.args.cli_scope !== undefined || req.args['cli-scope'] !== undefined) {
        return err(req.id, 'forbidden', 'Cannot change cli_scope from a group-scoped agent.');
      }

      if (conversationVerb?.allowedArgs) {
        const allowed = new Set([...CONVERSATION_BASE_ARGS, ...conversationVerb.allowedArgs]);
        if (Object.keys(req.args).some((key) => !allowed.has(key.replace(/-/g, '_')))) {
          return err(
            req.id,
            'forbidden',
            `Group-scoped ${def?.name} ${verb} may only change ${conversationVerb.allowedArgs.join(', ')}.`,
          );
        }
      }

      const fill: Record<string, unknown> = {
        agent_group_id: req.args.agent_group_id ?? ctx.agentGroupId,
        group: req.args.group ?? ctx.agentGroupId,
      };
      if (idIsAgentGroup) {
        fill.id = req.args.id ?? ctx.agentGroupId;
      }

      if (conversationVerb && scope?.conversation && req.args.help !== true) {
        const rowId = scope.conversation.resolveId({
          sessionId: ctx.sessionId,
          agentGroupId: ctx.agentGroupId,
          messagingGroupId: ctx.messagingGroupId,
        });
        if (!rowId) {
          const noun = def?.name ?? 'resource';
          return err(req.id, 'forbidden', `${noun[0].toUpperCase()}${noun.slice(1)} not found for this conversation.`);
        }
        fill.id = rowId;
      }
      req = { ...req, args: { ...req.args, ...fill } };

      const ownsRow = scope?.group?.ownsRow;
      if (ownsRow && cmd.generic === 'get' && req.args.id && !ownsRow(req.args.id as string, ctx.agentGroupId)) {
        return err(req.id, 'handler-error', `${def?.name} not found: ${req.args.id}`);
      }
    }
  }

  if (cmd.guard) {
    try {
      cmd.guard(req.args, ctx);
    } catch (e) {
      return failure(req.id, e);
    }
  }

  if (ctx.caller !== 'host' && cmd.access === 'approval' && !opts.approved) {
    const session = getSession(ctx.sessionId);
    if (!session) {
      return err(req.id, 'handler-error', 'Session not found.');
    }
    if (!getApprovalHandler(CLI_COMMAND_APPROVAL_ACTION)) {
      return err(req.id, 'handler-error', 'Approval-gated commands are unavailable: CLI approvals are not installed.');
    }
    const agentGroup = getAgentGroup(ctx.agentGroupId);
    const agentName = agentGroup?.name ?? ctx.agentGroupId;

    const argSummary = redactValue(
      Object.entries(req.args)
        .map(([k, v]) => `--${k} ${v}`)
        .join(' '),
    );

    const frameArgs = { ...req.args, _origin_session_id: ctx.sessionId };

    await requestApproval({
      session,
      agentName,
      action: CLI_COMMAND_APPROVAL_ACTION,
      payload: { frame: { id: req.id, command: req.command, args: frameArgs }, callerContext: ctx },
      title: `CLI: ${req.command}`,
      question: `Agent "${agentName}" wants to run:\n\`ncl ${req.command}${argSummary ? ' ' + argSummary : ''}\``,
    });

    return err(req.id, 'approval-pending', 'Approval request sent to admin. You will be notified of the result.');
  }

  let parsed: unknown;
  try {
    parsed = cmd.parseArgs(req.args);
  } catch (e) {
    return err(req.id, 'invalid-args', errMsg(e));
  }

  try {
    let data = await cmd.handler(parsed, ctx);

    if (ctx.caller === 'agent' && cmd.resource && cmd.generic) {
      if ((getGroupConfig(ctx.agentGroupId)?.cliScope ?? 'group') === 'group') {
        const def = getResource(cmd.resource);
        const groupField = def?.scopeField;
        if (!groupField) {
          return err(req.id, 'forbidden', `"${cmd.resource}" is not available in group scope.`);
        }
        if (Array.isArray(data)) {
          data = data.filter(
            (row) =>
              typeof row === 'object' &&
              row !== null &&
              (row as Record<string, unknown>)[groupField] === ctx.agentGroupId,
          );
        } else if (data && typeof data === 'object') {
          if ((data as Record<string, unknown>)[groupField] !== ctx.agentGroupId) {
            return err(req.id, 'forbidden', 'Resource belongs to a different agent group.');
          }
        }
      }
    }

    return { id: req.id, ok: true, data };
  } catch (e) {
    return failure(req.id, e);
  }
}

function failure(id: string, e: unknown): ResponseFrame {
  if (e instanceof CliCommandError) {
    return {
      id,
      ok: false,
      error: { code: e.code, message: e.message, ...(e.details === undefined ? {} : { details: e.details }) },
    };
  }
  return err(id, 'handler-error', errMsg(e));
}

function err(id: string, code: ErrorCode, message: string): ResponseFrame {
  return { id, ok: false, error: { code, message } };
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
