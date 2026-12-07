import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRsyncArgs,
  buildVerifyArgs,
  readCompleteManifest,
  remoteChecksumList,
  validateTarget,
} from './migration-transfer.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const target = { snapshotDir: '/tmp/snap', remote: 'oracle', remoteDir: '/data/nanoclaw' };

describe('migration transfer commands', () => {
  it('dry-runs unless applying and never deletes on the destination', () => {
    expect(buildRsyncArgs(target, false)).toEqual([
      '-aH',
      '--partial',
      '--itemize-changes',
      '--dry-run',
      '/tmp/snap/',
      'oracle:/data/nanoclaw/',
    ]);
    expect(buildRsyncArgs(target, true)).not.toContain('--dry-run');
    expect(buildRsyncArgs(target, true).some((arg) => arg.startsWith('--delete'))).toBe(false);
  });

  it('verifies on the server from stdin with absolute paths', () => {
    const hash = 'a'.repeat(64);
    expect(remoteChecksumList(`${hash}  state/v2.db\n${hash}  workspaces/g1/a b.md\n`, '/data/nanoclaw')).toBe(
      `${hash}  /data/nanoclaw/state/v2.db\n${hash}  /data/nanoclaw/workspaces/g1/a b.md\n`,
    );
    expect(buildVerifyArgs(target)).toEqual(['oracle', 'sha256sum', '--check', '--quiet', '--strict', '-']);
  });

  it('rejects remote names the remote shell would interpret', () => {
    expect(() => validateTarget({ ...target, remote: 'oracle;rm' })).toThrow();
    expect(() => validateTarget({ ...target, remote: '-oProxyCommand=x' })).toThrow();
    expect(() => validateTarget({ ...target, remoteDir: '/data/$(id)' })).toThrow();
    expect(() => validateTarget({ ...target, remoteDir: '/data/../etc' })).toThrow();
    expect(() => validateTarget({ ...target, remote: 'opc@192.0.2.13' })).not.toThrow();
  });

  it('refuses a snapshot that recorded copy failures', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-migration-transfer-'));
    dirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ failures: [{ path: 'x', error: 'y' }], files: [] }),
    );
    expect(() => readCompleteManifest(dir)).toThrow(/copy failure/);
  });
});
