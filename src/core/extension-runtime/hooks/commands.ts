/**
 * `registerCommand`: slash commands the Host answers itself.
 * `declareFixedRuntimeGroups`: groups the runtime-switch command must refuse.
 *
 * Merge rule: exclusive per command name, including the router's own
 * commands (checked when the table is installed).
 *
 * Errors: a failing command is recorded and rethrown to the router, which
 * has always let a command handler's error end that routing call.
 */
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { rethrow, unique } from '../extension-scope.js';

export function commandsApi(scope: ExtensionScope): ApiPart<'registerCommand' | 'declareFixedRuntimeGroups'> {
  return {
    declareFixedRuntimeGroups: (agentGroupIds) => {
      for (const id of agentGroupIds) {
        if (!scope.store.fixedRuntimeGroupIds.includes(id)) scope.store.fixedRuntimeGroupIds.push(id);
      }
    },
    registerCommand: (command) => {
      if (typeof command?.handle !== 'function') throw new Error(`Invalid Host command in ${scope.id}`);
      unique(
        'Host command',
        scope.store.commands.map((entry) => entry.command.name),
        command.name,
      );
      scope.store.commands.push({
        extensionId: scope.id,
        command: {
          name: command.name,
          aliases: command.aliases,
          adminOnly: command.adminOnly,
          scope: command.scope,
          handle: (ctx) =>
            scope.call(
              `command/${command.name}`,
              { causationId: ctx.event.message.id, agentGroupId: ctx.agentGroup.id },
              false,
              () => command.handle(ctx),
              rethrow,
            ),
        },
      });
    },
  };
}
