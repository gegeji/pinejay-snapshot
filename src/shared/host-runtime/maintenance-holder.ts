import type { ProcessStartObservation } from './process-identity.js';

export type MaintenanceHolderTick =
  | { state: 'owner-running' }
  | { state: 'owner-unknown'; error: string }
  | { state: 'waiting-for-writers'; error?: string }
  | { state: 'released' };

export function advanceMaintenanceHolder(
  owner: ProcessStartObservation,
  expectedStartedAt: string,
  release: () => boolean,
): MaintenanceHolderTick {
  if (owner.status === 'unknown') return { state: 'owner-unknown', error: owner.error };
  if (owner.status === 'running' && owner.pidStartedAt === expectedStartedAt) {
    return { state: 'owner-running' };
  }
  try {
    return release() ? { state: 'released' } : { state: 'waiting-for-writers' };
  } catch (error) {
    return {
      state: 'waiting-for-writers',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
