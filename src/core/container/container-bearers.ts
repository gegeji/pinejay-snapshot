import { newId } from '../../shared/contracts/shared/ids.js';
import type { ContainerBearerIdentity } from '../../shared/types.js';

const containerBearers = new Map<string, ContainerBearerIdentity>();

const hostActivity = new Map<string, () => void>();

export function markHostTurnActivity(bearer: string): void {
  hostActivity.get(bearer)?.();
}

export function lookupContainerBearer(bearer: string): ContainerBearerIdentity | null {
  return containerBearers.get(bearer) ?? null;
}

export function registerContainerBearer(bearer: string, identity: ContainerBearerIdentity): void {
  containerBearers.set(bearer, identity);
}

export function unregisterContainerBearer(bearer: string): void {
  containerBearers.delete(bearer);
  hostActivity.delete(bearer);
}

export function registerHostTurnBearer(
  identity: ContainerBearerIdentity,
  markActivity?: () => void,
): { bearer: string; release: () => void } {
  const bearer = newId('host-turn-bearer');
  registerContainerBearer(bearer, identity);
  if (markActivity) hostActivity.set(bearer, markActivity);
  return { bearer, release: () => unregisterContainerBearer(bearer) };
}
