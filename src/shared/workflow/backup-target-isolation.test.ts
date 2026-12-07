import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DATA_DIR } from '../config.js';
import { resolveBackupRoots } from './backup.js';

let synthetic: string;

beforeEach(() => {
  synthetic = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-backup-isolation-'));
  fs.mkdirSync(path.join(synthetic, 'data'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(synthetic, { recursive: true, force: true });
});

describe('backup target isolation', () => {
  it('resolves a synthetic root to that root, never to the live data directory', () => {
    const roots = resolveBackupRoots(synthetic, {});

    expect(roots.dataDir).toBe(path.join(synthetic, 'data'));
    expect(roots.dataDir).not.toBe(DATA_DIR);
    expect(path.resolve(roots.dataDir).startsWith(path.resolve(synthetic))).toBe(true);
  });

  it('still honours an explicit override', () => {
    const explicit = path.join(synthetic, 'elsewhere');
    expect(resolveBackupRoots(synthetic, { dataDir: explicit }).dataDir).toBe(explicit);
  });

  it('never resolves outside the root it was given', () => {
    const roots = resolveBackupRoots(synthetic, {});
    const escapes = path.relative(synthetic, roots.dataDir).startsWith('..');

    expect(escapes).toBe(false);
  });
});
