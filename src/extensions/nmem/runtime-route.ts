import { resolveSessionRoute } from '../../shared/groups-host/group-config.js';
import { channelRuntime } from '../../shared/groups-host/runtime-routes.js';
import type { Session } from '../../shared/types.js';

export function resolveNmemSessionRuntime(session: Session): string {
  return channelRuntime(resolveSessionRoute(session).route.channel);
}
