import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isSpawnPauseMarkerPresent, SPAWN_PAUSE_DENY_REASON, SPAWN_PAUSE_MARKER_PATH } from './spawn-pause-reader.js';

describe('isSpawnPauseMarkerPresent', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-pause-reader-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports present (hook blocks the Task spawn) when the marker exists', () => {
    const marker = path.join(dir, 'spawn-pause.marker');
    fs.writeFileSync(marker, '2026-07-03T00:00:00.000Z\n');
    expect(isSpawnPauseMarkerPresent(marker)).toBe(true);
  });

  it('reports absent (hook allows the Task spawn) when no marker exists', () => {
    const marker = path.join(dir, 'spawn-pause.marker');
    expect(isSpawnPauseMarkerPresent(marker)).toBe(false);
  });

  it('fail-open: an un-stat-able path reads as not-paused (hook allows)', () => {
    const throwingFs = {
      lstatSync: () => {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      },
    };
    expect(isSpawnPauseMarkerPresent('/workspace/spawn-pause.marker', throwingFs)).toBe(false);
  });

  it('defaults to the /workspace mount path and a non-empty deny reason', () => {
    expect(SPAWN_PAUSE_MARKER_PATH).toBe('/workspace/spawn-pause.marker');
    expect(SPAWN_PAUSE_DENY_REASON.length).toBeGreaterThan(0);
    expect(SPAWN_PAUSE_DENY_REASON).toContain('spawn pause');
  });
});
