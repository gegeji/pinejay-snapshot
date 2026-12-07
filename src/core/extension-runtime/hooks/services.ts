/**
 * `registerService` and `registerContainerService`: long-running work an
 * extension starts with the Host, and HTTP services containers call.
 *
 * Merge rules:
 * - Host services: broadcast by phase. The supervisor (`host-services.ts`)
 *   starts each phase's services in registration order and stops them in
 *   reverse; a service's `requires` must name an earlier one. Names are unique
 *   per extension. Failure handling is the service's own `failure` setting.
 * - Container services: exclusive per route and per environment variable
 *   name; a container reaches each by its own route.
 */
import type { HostService } from '../../../shared/contracts/host-service.js';
import { containerSharedDataAllowed, scopeContainerServiceBearer } from '../../../shared/contracts/host-service.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { unique } from '../extension-scope.js';

export function servicesApi(scope: ExtensionScope): ApiPart<'registerService' | 'registerContainerService'> {
  const { store } = scope;
  return {
    registerService: (service) => {
      if (!service?.name || typeof service.start !== 'function') {
        throw new Error(`Invalid Host service in ${scope.id}`);
      }
      unique(
        'Host service',
        store.services.map((entry) => `${entry.extensionId}/${entry.service.name}`),
        `${scope.id}/${service.name}`,
      );
      store.services.push({ extensionId: scope.id, service: service as HostService<unknown> });
    },
    registerContainerService: (service) => {
      if (
        !service.pathPrefix.startsWith('/') ||
        typeof service.createHandler !== 'function' ||
        (Array.isArray(service.agentGroupIds) && service.agentGroupIds.length === 0)
      ) {
        throw new Error(`Invalid container service in ${scope.id}: ${service.name}`);
      }
      const others = store.containerServices.map((entry) => entry.service);
      unique(
        'container service route',
        others.map((other) => other.pathPrefix),
        service.pathPrefix,
      );
      unique(
        'container service environment variable',
        others.flatMap((other) => [other.urlEnv, other.bearerEnv, other.agentGroupIdEnv].filter(Boolean) as string[]),
        service.urlEnv,
      );
      for (const env of [service.bearerEnv, service.agentGroupIdEnv]) {
        if (env) unique('container service environment variable', [service.urlEnv], env);
      }
      store.containerServices.push({
        extensionId: scope.id,
        service: {
          ...service,
          createHandler: (deps) =>
            service.createHandler({
              resolveBearerIdentity: scopeContainerServiceBearer(service, deps.resolveBearerIdentity, (groupId) =>
                containerSharedDataAllowed(
                  store.containerConfigs.map((entry) => entry.contribution),
                  groupId,
                ),
              ),
            }),
        },
      });
    },
  };
}

export function checkServiceRequirements(
  services: readonly { readonly extensionId: string; readonly service: HostService<unknown> }[],
  disabled: readonly string[],
): void {
  for (const { extensionId, service } of services) {
    for (const required of service.requires ?? []) {
      const owner = required.split('/')[0];
      if (disabled.includes(owner)) {
        throw new Error(
          `Cannot disable Host extensions: service ${extensionId}/${service.name} requires ${required}; disable ${extensionId} as well or keep ${owner} enabled`,
        );
      }
    }
  }
}
