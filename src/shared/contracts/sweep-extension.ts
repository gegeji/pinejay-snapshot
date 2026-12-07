import type Database from 'better-sqlite3';

import type { AgentGroup, Session } from '../types.js';

/**
 * Where in the per-session sweep body a phase runs.
 *
 * - `before-wake`: per-tick preparation, before the due-message count decides
 *   whether to spawn, on every tick whether or not anything wakes. Everything
 *   here must assume no container is starting.
 * - `after-wake`: reconciliation, after any spawn and after crashed-container
 *   cleanup has run.
 */
export type SweepPhasePoint = 'before-wake' | 'after-wake';

export interface SweepSessionContext {
  session: Session;
  agentGroup: AgentGroup;
  inDb: Database.Database;
  outDb: Database.Database | null;
  sweepIntervalMs: number;
}

interface SweepPhaseBase {
  id: string;
  point: SweepPhasePoint;
}

export interface InlineSweepPhase extends SweepPhaseBase {
  mode: 'inline';
  run(ctx: SweepSessionContext): void | Promise<void>;
}

/**
 * A phase that hands back work for the sweep to track but not await.
 *
 * Returning `undefined` means "nothing to do this tick" and is not a failure —
 * nMem export returns exactly that for non-channel sessions, for a session
 * already in flight, and when a recent probe says the server is down.
 */
export interface BackgroundSweepPhase extends SweepPhaseBase {
  mode: 'background';
  start(ctx: SweepSessionContext): Promise<void> | undefined;
}

export type SweepSessionPhase = InlineSweepPhase | BackgroundSweepPhase;

export interface SweepPhaseContribution {
  componentId: string;
  phases: readonly SweepSessionPhase[];
}

export interface SweepExtensions {
  beforeWake: readonly SweepSessionPhase[];
  afterWake: readonly SweepSessionPhase[];
}
