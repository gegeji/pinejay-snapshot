/**
 * `contributeContainerConfig` and `contributeInstructionFragment`: what an
 * extension adds when a container starts.
 *
 * Merge rules:
 * - Container configs: broadcast in registration order. `prepare` and
 *   `mcpServers` run one after another; mounts form a pipeline in which each
 *   contribution sees the mounts planned so far; environment variables are
 *   exclusive per name (checked at spawn). Names are unique per extension.
 * - Instruction fragments: broadcast in registration order into the group's
 *   CLAUDE.md; names are exclusive.
 *
 * Errors: every container config hook failure is recorded and refuses the
 * container start. A fragment that fails to render is recorded and left out,
 * so the container still starts without that fragment.
 */
import type { ExtensionContext } from '../../../shared/contracts/extension-context.js';
import { DISABLED_EXTENSIONS_ENV } from '../../../shared/contracts/shared/extension-features.js';
import type { ApiPart, ExtensionScope, RegistrationStore } from '../extension-scope.js';
import { rethrow, unique } from '../extension-scope.js';

export function containerApi(
  scope: ExtensionScope,
): ApiPart<'contributeContainerConfig' | 'contributeInstructionFragment'> {
  const { store } = scope;
  return {
    contributeContainerConfig: (contribution) => {
      unique(
        'container config contribution',
        store.containerConfigs.map((entry) => `${entry.extensionId}/${entry.contribution.name}`),
        `${scope.id}/${contribution.name}`,
      );
      const { mounts, prepare, mcpServers, env, allowSharedData } = contribution;
      const groupContext = (agentGroupId: string, sessionId?: string): ExtensionContext => ({
        causationId: agentGroupId,
        agentGroupId,
        sessionId,
      });
      const hook = `container-config/${contribution.name}`;
      store.containerConfigs.push({
        extensionId: scope.id,
        contribution: {
          name: contribution.name,
          allowSharedData: allowSharedData
            ? (groupId) =>
                scope.sync(
                  'container-data-policy/' + contribution.name,
                  { agentGroupId: groupId },
                  false,
                  () => allowSharedData(groupId),
                  rethrow,
                )
            : undefined,
          prepare: prepare
            ? (context) =>
                scope.call(
                  `${hook}/prepare`,
                  groupContext(context.agentGroupId, context.sessionId),
                  false,
                  () => prepare(context),
                  rethrow,
                )
            : undefined,
          mcpServers: mcpServers
            ? (context) =>
                scope.sync(
                  `${hook}/mcp-servers`,
                  groupContext(context.session.agent_group_id, context.session.id),
                  false,
                  () => mcpServers(context),
                  rethrow,
                )
            : undefined,
          mounts: mounts
            ? (context) => scope.sync(hook, groupContext(context.agentGroupId), false, () => mounts(context), rethrow)
            : undefined,
          env: env
            ? (context) =>
                scope.sync(`${hook}/env`, groupContext(context.agentGroupId), false, () => env(context), rethrow)
            : undefined,
          trustedTimeoutTools: contribution.trustedTimeoutTools
            ? Object.freeze([...contribution.trustedTimeoutTools])
            : undefined,
        },
      });
    },
    contributeInstructionFragment: (contribution) => {
      if (typeof contribution?.render !== 'function') {
        throw new Error(`Invalid instruction fragment in ${scope.id}`);
      }
      unique(
        'instruction fragment',
        store.instructionFragments.map((entry) => entry.contribution.name),
        contribution.name,
      );
      store.instructionFragments.push({
        extensionId: scope.id,
        contribution: {
          name: contribution.name,
          render: (group) =>
            scope.sync(
              `instruction-fragment/${contribution.name}`,
              { causationId: group.id, agentGroupId: group.id },
              false,
              () => contribution.render(group),
              () => null,
            ),
        },
      });
    },
  };
}

export function addDisabledExtensionsConfig(store: RegistrationStore, disabled: readonly string[]): void {
  if (disabled.length === 0) return;
  store.containerConfigs.push({
    extensionId: 'extension-host',
    contribution: Object.freeze({
      name: 'disabled-extensions',
      env: () => [{ name: DISABLED_EXTENSIONS_ENV, value: disabled.join(','), forward: true }],
    }),
  });
}
