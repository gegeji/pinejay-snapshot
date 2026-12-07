import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, it, expect, afterEach, vi } from 'vitest';

const originalCwd = process.cwd();
const originalEnvTz = process.env.TZ;
const tmpRoots: string[] = [];

afterEach(() => {
  process.chdir(originalCwd);
  if (originalEnvTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalEnvTz;
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.resetModules();
});

function chdirToTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-setup-timezone-'));
  tmpRoots.push(dir);
  process.chdir(dir);
  return dir;
}

async function runTimezone(args: string[]): Promise<void> {
  const mod = await import('./timezone.js');
  await mod.run(args);
}

describe('timezone step resolution priority', () => {
  it('prefers an explicit --tz flag over everything else, and rewrites .env', async () => {
    chdirToTmp();
    fs.writeFileSync('.env', 'TZ=Europe/Paris\n');
    process.env.TZ = 'America/New_York';

    await runTimezone(['--tz', 'Asia/Tokyo']);

    expect(fs.readFileSync('.env', 'utf-8')).toBe('TZ=Asia/Tokyo\n');
  });

  it('leaves a matching .env value untouched (no rewrite) when nothing overrides it', async () => {
    chdirToTmp();
    fs.writeFileSync('.env', 'TZ=Europe/Paris\n');
    delete process.env.TZ;

    await runTimezone([]);

    expect(fs.readFileSync('.env', 'utf-8')).toBe('TZ=Europe/Paris\n');
  });

  it('strips quotes from an existing .env TZ value before comparing/resolving', async () => {
    chdirToTmp();
    fs.writeFileSync('.env', 'TZ="Asia/Tokyo"\n');
    delete process.env.TZ;

    await runTimezone([]);

    expect(fs.readFileSync('.env', 'utf-8')).toBe('TZ="Asia/Tokyo"\n');
  });
});

describe('timezone step .env mutation shape', () => {
  it('appends a TZ line to an existing .env that lacks one', async () => {
    chdirToTmp();
    fs.writeFileSync('.env', 'FOO=bar\n');
    delete process.env.TZ;

    await runTimezone(['--tz', 'Asia/Tokyo']);

    expect(fs.readFileSync('.env', 'utf-8')).toBe('FOO=bar\nTZ=Asia/Tokyo\n');
  });

  it('replaces an existing TZ line in place, preserving surrounding lines', async () => {
    chdirToTmp();
    fs.writeFileSync('.env', 'FOO=bar\nTZ=Old/Zone\nBAZ=qux\n');
    delete process.env.TZ;

    await runTimezone(['--tz', 'Asia/Tokyo']);

    expect(fs.readFileSync('.env', 'utf-8')).toBe('FOO=bar\nTZ=Asia/Tokyo\nBAZ=qux\n');
  });

  it('creates a new .env when none exists', async () => {
    chdirToTmp();
    delete process.env.TZ;
    expect(fs.existsSync('.env')).toBe(false);

    await runTimezone(['--tz', 'Asia/Tokyo']);

    expect(fs.readFileSync('.env', 'utf-8')).toBe('TZ=Asia/Tokyo\n');
  });
});

describe('timezone step needs-user-input path', () => {
  it('reports NEEDS_USER_INPUT and writes nothing when no candidate resolves', async () => {
    vi.resetModules();
    vi.doMock('../src/shared/contracts/shared/timezone.js', () => ({ isValidTimezone: () => false }));
    chdirToTmp();
    delete process.env.TZ;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const mod = await import('./timezone.js');
    await mod.run(['--tz', 'Not/AZone']);

    expect(fs.existsSync('.env')).toBe(false);
    const emitted = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(emitted).toContain('NEEDS_USER_INPUT: true');
    expect(emitted).toContain('STATUS: needs_input');

    logSpy.mockRestore();
    vi.doUnmock('../src/shared/contracts/shared/timezone.js');
  });
});
