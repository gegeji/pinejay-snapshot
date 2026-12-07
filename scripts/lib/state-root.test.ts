import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeConfigHash, readStorageRootsConfig } from '../../src/shared/storage/roots-config.js';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pinejay-shell-roots-'));
  homes.push(home);
  const project = path.join(home, 'code');
  const base = {
    formatVersion: 1,
    installId: 'test-install',
    codeRoot: project,
    configRoot: path.join(home, 'config'),
    stateRoot: path.join(home, 'state'),
    workspaceRoot: path.join(home, 'workspaces'),
    cacheRoot: path.join(home, 'cache'),
  };
  const write = (brand: string, data: unknown = { ...base, configHash: computeConfigHash(base) }) => {
    const file = path.join(home, '.config', brand, 'storage-roots.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  };
  const run = (root = project) =>
    spawnSync(
      '/bin/sh',
      ['-c', '. "$1"; nanoclaw_state_root "$2"', 'sh', path.resolve('scripts/lib/state-root.sh'), root],
      { env: { ...process.env, HOME: home }, encoding: 'utf8' },
    );
  return { home, project, base, write, run };
}
describe('shell and Host storage declaration parity', () => {
  it('reads missing declarations without creating state', () => {
    const f = fixture();
    expect(f.run().stdout.trim()).toBe(path.join(f.project, 'data'));
    expect(readStorageRootsConfig(f.home)).toBeNull();
    expect(fs.readdirSync(f.home)).toEqual([]);
  });
  it.each(process.platform === 'darwin' ? ['nanoclaw', 'pinejay'] : ['nanoclaw'])(
    'uses validated %s roots only for their checkout',
    (brand) => {
      const f = fixture();
      f.write(brand);
      expect(f.run().status).toBe(0);
      expect(f.run().stdout.trim()).toBe(readStorageRootsConfig(f.home)?.stateRoot);
      expect(f.run(path.join(f.home, 'other')).stdout.trim()).toBe(path.join(f.home, 'other/data'));
    },
  );
  it.each(['{invalid', 'bad-hash'])('rejects damaged declarations (%s)', (damage) => {
    const f = fixture();
    f.write(
      process.platform === 'darwin' ? 'pinejay' : 'nanoclaw',
      damage === 'bad-hash' ? { ...f.base, configHash: 'wrong' } : damage,
    );
    expect(f.run().status).not.toBe(0);
    expect(f.run().stdout).toBe('');
    expect(() => readStorageRootsConfig(f.home)).toThrow();
  });
  it.skipIf(process.platform !== 'darwin')('rejects dual declarations instead of selecting a database', () => {
    const f = fixture();
    f.write('pinejay');
    f.write('nanoclaw');
    expect(f.run().status).not.toBe(0);
    expect(f.run().stdout).toBe('');
    expect(() => readStorageRootsConfig(f.home)).toThrow();
  });
});
