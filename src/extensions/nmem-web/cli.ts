import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import {
  CLI_PANEL_WRITES_SETTING,
  CliCommandError,
  assertPanelWriteAllowed,
  confirmed,
  panelWriteActor,
  panelWriteOperationId,
  panelWriteResult,
  panelWritesMode,
  type CliOperation,
  type CliResource,
} from '../../shared/contracts/cli-resource.js';
import type { CallerContext } from '../../shared/contracts/shared/ncl-frame.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getSession } from '../../shared/db/sessions.js';
import { agentActorId } from '../../shared/runtime-board/agent-credentials.js';
import { queryNmemPolicyView, type NmemPolicyWriteRouter } from './policy.js';

type Args = Record<string, unknown>;

function agentActor(sessionId: string): string {
  const session = getSession(sessionId);
  const group = session ? getAgentGroup(session.agent_group_id) : undefined;
  return agentActorId(group?.name ?? sessionId);
}

function scope(args: Args): { scopeType: unknown; scopeId: unknown } {
  return { scopeType: args.scope_type, scopeId: args.scope_id };
}

const SCOPE = '--scope-type default|logical_channel|messaging_group [--scope-id <id>, not needed for default]';

export function memoryPolicyCliResource(
  router: NmemPolicyWriteRouter,
  settings: Pick<HostExtensionSettings, 'get'>,
): CliResource {
  const write = (description: string, pathname: string, body: (args: Args) => Args): CliOperation => ({
    access: 'approval',
    description,
    guard: (args: Args, ctx: CallerContext) =>
      assertPanelWriteAllowed(panelWritesMode(settings.get(CLI_PANEL_WRITES_SETTING)), args, ctx),
    handler: async (args, ctx) => {
      const opId = panelWriteOperationId(args, () => newId('op'));
      const answer = await router.handle({
        method: 'POST',
        pathname,
        body: { ...body(args), opId, ...(confirmed(args) ? { confirm: true } : {}) },
        actorId: panelWriteActor(args, ctx, agentActor),
      });
      if (!answer) throw new CliCommandError('handler-error', `No memory policy route ${pathname}`);
      return { opId, ...panelWriteResult(answer) };
    },
  });
  return {
    name: 'memory-policy',
    plural: 'memory-policy',
    table: 'nmem_scope_settings',
    idColumn: 'scope_id',
    columns: [],
    operations: {},
    description:
      'Memory capability and export settings per scope, as on the memory settings page, through the same handler ' +
      `and audit. Changes that widen access ask for --yes. ${CLI_PANEL_WRITES_SETTING} switches them as for board.`,
    customOperations: {
      get: {
        access: 'open',
        description: 'The stored scope settings and what each active session gets from them.',
        handler: async () => queryNmemPolicyView(),
      },
      update: write(
        `Set a scope: ${SCOPE} [--capability inherit|observe|contribute|curate|admin] [--export inherit|enabled|disabled] ` +
          '[--working-memory inherit|enabled|disabled] [--space <space id> | --clear-space] [--yes] [--op-id <id>].',
        '/api/nmem/policy/scopes/update',
        (args) => {
          const space =
            args.clear_space === true || args.clear_space === 'true'
              ? { space: null }
              : typeof args.space === 'string'
                ? { space: args.space }
                : {};
          return {
            ...scope(args),
            ...(args.capability !== undefined ? { capabilityMode: args.capability } : {}),
            ...(args.export !== undefined ? { exportMode: args.export } : {}),
            ...(args.working_memory !== undefined ? { workingMemoryMode: args.working_memory } : {}),
            ...space,
          };
        },
      ),
      unset: write(
        `Remove a scope's stored setting so it inherits again: ${SCOPE} [--yes] [--op-id <id>].`,
        '/api/nmem/policy/scopes/unset',
        (args) => scope(args),
      ),
    },
  };
}
