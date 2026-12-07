import fs from 'node:fs';
import path from 'node:path';

import { SPAWN_PAUSE_MARKER } from '../../shared/contracts/shared/spawn-pause-marker.js';

export interface MarkerFs {
  existsSync: (p: fs.PathLike) => boolean;
  writeFileSync: (p: fs.PathLike, data: string) => void;
  rmSync: (p: fs.PathLike, opts?: { force?: boolean }) => void;
}

export function spawnPauseMarkerFile(sessionDirPath: string): string {
  return path.join(sessionDirPath, SPAWN_PAUSE_MARKER);
}

export function reconcileSpawnPauseMarker(
  sessionDirPath: string,
  paused: boolean,
  now: string,
  fsImpl: MarkerFs = fs,
): 'wrote' | 'cleared' | 'noop' {
  if (!fsImpl.existsSync(sessionDirPath)) return 'noop';
  const file = spawnPauseMarkerFile(sessionDirPath);
  const exists = fsImpl.existsSync(file);
  if (paused && !exists) {
    fsImpl.writeFileSync(file, `${now}\n`);
    return 'wrote';
  }
  if (!paused && exists) {
    fsImpl.rmSync(file, { force: true });
    return 'cleared';
  }
  return 'noop';
}
