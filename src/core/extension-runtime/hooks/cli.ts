/**
 * `registerCliResource` and `registerCliCommand`: what the `ncl` socket can run.
 *
 * Merge rule: exclusive per command name. A resource counts as the commands it
 * expands to (its list/get/create/update/delete verbs, custom verbs and the
 * core's `<plural>-help`), so two extensions cannot define the same command or
 * the same resource, and nothing can take the core's own `help`.
 *
 * Errors: a handler's error is turned into a `handler-error` response by the
 * dispatcher, so nothing is wrapped here.
 */
import { expandCliResource } from '../../cli/crud.js';
import type { RegistrationStore } from '../extension-scope.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { unique } from '../extension-scope.js';

function takenCommandNames(store: RegistrationStore): string[] {
  return [
    'help',
    ...store.cliCommands.map((entry) => entry.command.name),
    ...store.cliResources.flatMap((entry) => [
      `${entry.resource.plural}-help`,
      ...expandCliResource(entry.resource).map((command) => command.name),
    ]),
  ];
}

export function cliApi(scope: ExtensionScope): ApiPart<'registerCliResource' | 'registerCliCommand'> {
  return {
    registerCliResource: (resource) => {
      unique(
        'CLI resource',
        scope.store.cliResources.map((entry) => entry.resource.plural),
        resource?.plural,
      );
      const commands = expandCliResource(resource);
      const taken = takenCommandNames(scope.store);
      for (const name of [`${resource.plural}-help`, ...commands.map((command) => command.name)]) {
        unique('CLI command', taken, name);
        taken.push(name);
      }
      scope.store.cliResources.push({ extensionId: scope.id, resource });
    },
    registerCliCommand: (command) => {
      if (typeof command?.handler !== 'function' || typeof command.parseArgs !== 'function') {
        throw new Error(`Invalid CLI command in ${scope.id}`);
      }
      unique('CLI command', takenCommandNames(scope.store), command.name);
      scope.store.cliCommands.push({ extensionId: scope.id, command });
    },
  };
}
