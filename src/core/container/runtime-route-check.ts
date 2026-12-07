import type { OutletRegistry } from '../../shared/db/api-routing.js';
import {
  RuntimeRouteConfigurationError,
  channelRuntime,
  routeAuth,
  type ResolvedRuntimeRoute,
} from '../../shared/groups-host/runtime-routes.js';
import { listInstalledProviders } from '../../shared/providers/provider-container-registry.js';
import { protocolFamilyForProvider } from './provider-family.js';

let currentOutletRegistry: OutletRegistry | undefined;

export function setOutletRegistry(registry: OutletRegistry | undefined): void {
  currentOutletRegistry = registry;
}

export function checkRouteCanStart(resolved: ResolvedRuntimeRoute): void {
  const { id, route } = resolved;
  const provider = channelRuntime(route.channel);
  const installed = listInstalledProviders();
  if (!installed.includes(provider)) {
    throw new RuntimeRouteConfigurationError(
      'unsupported-runtime',
      `Runtime route '${id}' uses runtime '${provider}', which is not installed ` +
        `(installed runtimes: ${installed.join(', ')})`,
      id,
      provider,
    );
  }
  const auth = routeAuth(route);
  if (auth.mode !== 'api-key') return;
  const outletId = auth.outlet;
  if (currentOutletRegistry) {
    const outlet = currentOutletRegistry.outlets.get(outletId);
    if (!outlet) {
      throw new RuntimeRouteConfigurationError(
        'unknown-api-outlet',
        `Runtime route '${id}' names unknown API outlet '${outletId}'`,
        id,
        provider,
      );
    }
    const family = protocolFamilyForProvider(provider);
    if (outlet.protocolFamily !== family) {
      throw new RuntimeRouteConfigurationError(
        'incompatible-api-outlet',
        `Runtime route '${id}' outlet '${outlet.id}' uses ${outlet.protocolFamily}, but ${provider} requires ${family}`,
        id,
        provider,
      );
    }
  }
}
