import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SPAWN_PAUSE_MARKER } from '../../shared/contracts/shared/spawn-pause-marker.js';
import { reconcileSpawnPauseMarker, spawnPauseMarkerFile } from './spawn-pause-markers.js';

const NOW = '2026-07-02T00:00:00.000Z';
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-pause-marker-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('reconcileSpawnPauseMarker', () => {
  it('writes the marker when paused and none exists', () => {
    expect(reconcileSpawnPauseMarker(dir, true, NOW)).toBe('wrote');
    expect(fs.existsSync(spawnPauseMarkerFile(dir))).toBe(true);
    expect(fs.readFileSync(spawnPauseMarkerFile(dir), 'utf8')).toContain(NOW);
  });

  it('is a noop when paused and the marker already exists (idempotent)', () => {
    reconcileSpawnPauseMarker(dir, true, NOW);
    expect(reconcileSpawnPauseMarker(dir, true, '2026-07-02T02:00:00.000Z')).toBe('noop');
    expect(fs.readFileSync(spawnPauseMarkerFile(dir), 'utf8')).toContain(NOW);
  });

  it('clears the marker when not paused', () => {
    reconcileSpawnPauseMarker(dir, true, NOW);
    expect(reconcileSpawnPauseMarker(dir, false, NOW)).toBe('cleared');
    expect(fs.existsSync(spawnPauseMarkerFile(dir))).toBe(false);
  });

  it('is a noop when not paused and no marker exists', () => {
    expect(reconcileSpawnPauseMarker(dir, false, NOW)).toBe('noop');
    expect(fs.existsSync(spawnPauseMarkerFile(dir))).toBe(false);
  });

  it('fail-open: a missing session dir is a noop, never throws', () => {
    const gone = path.join(dir, 'does-not-exist');
    fs.rmSync(dir, { recursive: true, force: true });
    expect(reconcileSpawnPauseMarker(gone, true, NOW)).toBe('noop');
  });

  it('the marker file is named spawn-pause.marker at the session-dir root', () => {
    expect(spawnPauseMarkerFile('/workspace')).toBe(path.join('/workspace', SPAWN_PAUSE_MARKER));
  });
});
