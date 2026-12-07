import { spawn } from 'node:child_process';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { TEST_STORAGE_SANDBOX_ENV } from '../../src/shared/storage/test-guard.js';

vi.mock('../../src/shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/config.js')>();
  return {
    ...actual,
    get DATA_DIR() {
      return path.join(process.cwd(), 'data');
    },
  };
});

const tmpDirs: string[] = [];
const originalCwd = process.cwd();
const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

function mkTestDir(): string {
  const dir = fs.mkdtempSync(path.join(process.env[TEST_STORAGE_SANDBOX_ENV]!, 'nanoclaw-diagnostics-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  process.chdir(originalCwd);
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('installId', () => {
  it('creates data/install-id with a fresh lowercase UUID when missing', async () => {
    process.chdir(mkTestDir());
    vi.resetModules();
    const { installId } = await import('./diagnostics.js');
    const id = installId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(fs.readFileSync('data/install-id', 'utf-8').trim()).toBe(id);
    expect(fs.statSync('data/install-id').mode & 0o777).toBe(0o600);
  });

  it('reads back an existing canonical install id instead of generating a new one', async () => {
    const dir = mkTestDir();
    process.chdir(dir);
    fs.mkdirSync('data', { recursive: true });
    fs.writeFileSync('data/install-id', `${UUID_A}\n`);
    vi.resetModules();
    const { installId } = await import('./diagnostics.js');
    expect(installId()).toBe(UUID_A);
  });

  it('rejects an existing malformed id without overwriting it', async () => {
    process.chdir(mkTestDir());
    fs.mkdirSync('data', { recursive: true });
    fs.writeFileSync('data/install-id', 'fixed-test-id-1234\n');
    vi.resetModules();
    const { installId } = await import('./diagnostics.js');

    expect(() => installId()).toThrow('must be a canonical lowercase UUID');
    expect(fs.readFileSync('data/install-id', 'utf8')).toBe('fixed-test-id-1234\n');
  });

  it('detects when the cached identity changes on disk', async () => {
    process.chdir(mkTestDir());
    fs.mkdirSync('data', { recursive: true });
    fs.writeFileSync('data/install-id', `${UUID_A}\n`);
    vi.resetModules();
    const { installId } = await import('./diagnostics.js');
    expect(installId()).toBe(UUID_A);

    fs.writeFileSync('data/install-id', `${UUID_B}\n`);
    expect(() => installId()).toThrow('changed while setup was running');
  });

  it('concurrent setup processes converge on the exclusively created id', async () => {
    const dir = mkTestDir();
    const childHome = mkTestDir();
    const tsx = path.join(originalCwd, 'node_modules', '.bin', 'tsx');
    const moduleUrl = pathToFileURL(path.join(originalCwd, 'setup', 'lib', 'diagnostics.ts')).href;
    const source = `import { installId } from ${JSON.stringify(moduleUrl)}; process.stdout.write(installId());`;
    const run = () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(tsx, ['-e', source], {
          cwd: dir,
          env: { ...process.env, HOME: childHome },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
        child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
        child.once('error', reject);
        child.once('close', (code) => {
          if (code === 0) resolve(stdout);
          else reject(new Error(`setup child exited ${code}: ${stderr}`));
        });
      });

    const ids = await Promise.all(Array.from({ length: 6 }, () => run()));
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(fs.readFileSync(path.join(dir, 'data', 'install-id'), 'utf8').trim()).toBe(ids[0]);
  });
});

describe('emit', () => {
  it('creates the required install id but sends nothing when NANOCLAW_NO_DIAGNOSTICS=1', async () => {
    const dir = mkTestDir();
    process.chdir(dir);
    vi.stubEnv('NANOCLAW_NO_DIAGNOSTICS', '1');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const { emit } = await import('./diagnostics.js');
    emit('step_started', { step: 'container' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, 'data', 'install-id'), 'utf8')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\n$/,
    );
  });

  it('never contacts a telemetry collector by default', async () => {
    process.chdir(mkTestDir());
    vi.stubEnv('NANOCLAW_NO_DIAGNOSTICS', undefined);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const { emit, installId } = await import('./diagnostics.js');
    const id = installId();
    emit('step_completed', { step: 'container', duration_ms: 42 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(installId()).toBe(id);
  });

  it('does not send diagnostics under an invalid existing install id', async () => {
    process.chdir(mkTestDir());
    fs.mkdirSync('data', { recursive: true });
    fs.writeFileSync('data/install-id', 'invalid\n');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const { emit } = await import('./diagnostics.js');

    expect(() => emit('setup_aborted')).toThrow('must be a canonical lowercase UUID');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
