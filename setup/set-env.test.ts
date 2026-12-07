import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { run } from './set-env.js';

const originalCwd = process.cwd();
const tmpRoots: string[] = [];

afterEach(() => {
  process.chdir(originalCwd);
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function chdirToTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-setup-set-env-'));
  tmpRoots.push(dir);
  process.chdir(dir);
  return dir;
}

describe('set-env validation', () => {
  it('rejects a missing --key', async () => {
    chdirToTmp();
    await expect(run(['--value', 'x'])).rejects.toThrow('--key <KEY> is required');
  });

  it('rejects a missing --value', async () => {
    chdirToTmp();
    await expect(run(['--key', 'FOO'])).rejects.toThrow('--value <VALUE> is required');
  });

  it('rejects a key that is not UPPER_SNAKE_CASE', async () => {
    chdirToTmp();
    await expect(run(['--key', 'foo_bar', '--value', 'x'])).rejects.toThrow('Invalid env key');
    await expect(run(['--key', '1FOO', '--value', 'x'])).rejects.toThrow('Invalid env key');
    await expect(run(['--key', 'FOO-BAR', '--value', 'x'])).rejects.toThrow('Invalid env key');
  });

  it('accepts an empty value (distinct from a missing --value)', async () => {
    chdirToTmp();
    await run(['--key', 'FOO', '--value', '']);
    expect(fs.readFileSync('.env', 'utf-8')).toBe('FOO=\n');
  });
});

describe('set-env write/update', () => {
  it('creates a new .env when none exists', async () => {
    chdirToTmp();
    await run(['--key', 'FOO', '--value', 'bar']);
    expect(fs.readFileSync('.env', 'utf-8')).toBe('FOO=bar\n');
  });

  it('appends a new key to an existing .env', async () => {
    chdirToTmp();
    fs.writeFileSync('.env', 'EXISTING=1\n');
    await run(['--key', 'FOO', '--value', 'bar']);
    expect(fs.readFileSync('.env', 'utf-8')).toBe('EXISTING=1\nFOO=bar\n');
  });

  it('adds a newline before appending when the file does not already end in one', async () => {
    chdirToTmp();
    fs.writeFileSync('.env', 'EXISTING=1');
    await run(['--key', 'FOO', '--value', 'bar']);
    expect(fs.readFileSync('.env', 'utf-8')).toBe('EXISTING=1\nFOO=bar\n');
  });

  it('replaces an existing key in place, preserving other lines', async () => {
    chdirToTmp();
    fs.writeFileSync('.env', 'BEFORE=1\nFOO=old\nAFTER=1\n');
    await run(['--key', 'FOO', '--value', 'new']);
    expect(fs.readFileSync('.env', 'utf-8')).toBe('BEFORE=1\nFOO=new\nAFTER=1\n');
  });

  it('writes a value containing regex replacement patterns ($&, $1, $$) verbatim', async () => {
    chdirToTmp();
    fs.writeFileSync('.env', 'FOO=old\n');
    await run(['--key', 'FOO', '--value', 'abc$&$1$$def']);
    expect(fs.readFileSync('.env', 'utf-8')).toBe('FOO=abc$&$1$$def\n');
  });
});

describe('set-env container-sync retirement', () => {
  it('writes only the canonical host .env and omits container-sync status', async () => {
    const tempDir = chdirToTmp();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});

    await run(['--key', 'TELEGRAM_BOT_TOKEN', '--value', 'test-secret']);

    expect(fs.readFileSync(path.join(tempDir, '.env'), 'utf8')).toBe('TELEGRAM_BOT_TOKEN=test-secret\n');
    expect(fs.existsSync(path.join(tempDir, 'data', 'env', 'env'))).toBe(false);
    expect(consoleLog).toHaveBeenCalledWith(expect.not.stringContaining('SYNCED_TO_CONTAINER'));
  });

  it('rejects the retired sync flag before writing any file', async () => {
    const tempDir = chdirToTmp();
    await expect(run(['--key', 'TELEGRAM_BOT_TOKEN', '--value', 'test-secret', '--sync-container'])).rejects.toThrow(
      'root .env must remain host-only',
    );

    expect(fs.existsSync(path.join(tempDir, '.env'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, 'data'))).toBe(false);
  });
});
