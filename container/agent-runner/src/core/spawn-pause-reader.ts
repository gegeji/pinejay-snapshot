import fs from 'node:fs';

import { SPAWN_PAUSE_MARKER } from '@shared/spawn-pause-marker.js';

export const SPAWN_PAUSE_MARKER_PATH = `/workspace/${SPAWN_PAUSE_MARKER}`;

export const SPAWN_PAUSE_DENY_REASON =
  'Global spawn pause is active — finish your current work and do not spawn new subagents. ' +
  'This is an operator switch; already-running subagents keep running and are unaffected.';

export interface MarkerStatFs {
  lstatSync: (p: fs.PathLike) => unknown;
}

export function isSpawnPauseMarkerPresent(
  markerPath: string = SPAWN_PAUSE_MARKER_PATH,
  fsImpl: MarkerStatFs = fs,
): boolean {
  try {
    fsImpl.lstatSync(markerPath);
    return true;
  } catch {
    return false;
  }
}
