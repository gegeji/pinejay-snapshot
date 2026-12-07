import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SessionReadCache } from './session-read-cache.js';

let dir: string;
let dbPath: string;

function ageFile(file: string, secondsAgo: number): void {
  const at = new Date(Date.now() - secondsAgo * 1000);
  fs.utimesSync(file, at, at);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-read-cache-'));
  dbPath = path.join(dir, 'inbound.db');
  fs.writeFileSync(dbPath, 'v1');
  ageFile(dbPath, 60);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('SessionReadCache', () => {
  it('reuses a read while the file is unchanged and the value has not expired', () => {
    const cache = new SessionReadCache();
    let loads = 0;
    const load = () => ({ value: ++loads, validUntilMs: 2_000 });
    expect(cache.read('inbound', dbPath, 1_000, load)).toBe(1);
    expect(cache.read('inbound', dbPath, 1_500, load)).toBe(1);
    expect(cache.read('inbound', dbPath, 2_000, load)).toBe(2);
  });

  it('reads again when the database or its WAL changes', () => {
    const cache = new SessionReadCache();
    let loads = 0;
    const load = () => ({ value: ++loads, validUntilMs: Infinity });
    cache.read('inbound', dbPath, 0, load);
    fs.writeFileSync(dbPath, 'v2-longer');
    ageFile(dbPath, 30);
    expect(cache.read('inbound', dbPath, 0, load)).toBe(2);

    fs.writeFileSync(`${dbPath}-wal`, 'frame');
    ageFile(`${dbPath}-wal`, 30);
    expect(cache.read('inbound', dbPath, 0, load)).toBe(3);
    expect(cache.read('inbound', dbPath, 0, load)).toBe(3);
  });

  it('does not keep a read of a file written within the last second', () => {
    const cache = new SessionReadCache();
    fs.writeFileSync(dbPath, 'fresh');
    let loads = 0;
    const load = () => ({ value: ++loads, validUntilMs: Infinity });
    cache.read('inbound', dbPath, 0, load);
    expect(cache.read('inbound', dbPath, 0, load)).toBe(2);
  });

  it('never caches a missing file or a failed read', () => {
    const cache = new SessionReadCache();
    const missing = path.join(dir, 'missing.db');
    let loads = 0;
    const load = () => ({ value: ++loads, validUntilMs: Infinity });
    cache.read('inbound', missing, 0, load);
    expect(cache.read('inbound', missing, 0, load)).toBe(2);

    expect(() =>
      cache.read('inbound', dbPath, 0, () => {
        throw new Error('database disk image is malformed');
      }),
    ).toThrow('malformed');
    expect(cache.size).toBe(0);
  });

  it('keeps separate readers of one file apart and sweeps entries no longer read', () => {
    const cache = new SessionReadCache();
    expect(cache.read('a', dbPath, 0, () => ({ value: 'a', validUntilMs: Infinity }))).toBe('a');
    expect(cache.read('b', dbPath, 0, () => ({ value: 'b', validUntilMs: Infinity }))).toBe('b');
    cache.sweep();
    expect(cache.size).toBe(2);
    cache.read('a', dbPath, 0, () => ({ value: 'a2', validUntilMs: Infinity }));
    cache.sweep();
    expect(cache.size).toBe(1);
  });
});
