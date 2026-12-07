import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const repositoryRoot = process.cwd();
const diagnosticsScript = path.join(repositoryRoot, 'setup', 'lib', 'diagnostics.sh');
const roots: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-diagnostics-shell-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'fake-bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'fake-bin', 'uuidgen'), '#!/bin/sh\nprintf "%s\\n" "$NANOCLAW_TEST_UUID"\n', {
    mode: 0o755,
  });
  return root;
}

function shellEnvironment(root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${path.join(root, 'fake-bin')}:${process.env.PATH ?? ''}`,
    NANOCLAW_PROJECT_ROOT: root,
    DIAGNOSTICS_SH: diagnosticsScript,
    ...extra,
  };
}

function runInstallId(root: string, id: string) {
  return spawnSync('bash', ['-c', 'source "$DIAGNOSTICS_SH"; ph_install_id'], {
    encoding: 'utf8',
    env: shellEnvironment(root, { NANOCLAW_TEST_UUID: id }),
  });
}

function runInstallIdAsync(root: string, id: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-c', 'source "$DIAGNOSTICS_SH"; ph_install_id'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: shellEnvironment(root, { NANOCLAW_TEST_UUID: id }),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`diagnostics shell exited ${code}: ${stderr}`));
    });
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('diagnostics.sh installation identity', () => {
  it('returns an existing canonical lowercase UUID unchanged', () => {
    const root = makeRoot();
    const id = '11111111-1111-4111-8111-111111111111';
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data', 'install-id'), `${id}\n`);

    const result = runInstallId(root, '22222222-2222-4222-8222-222222222222');

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(id);
    expect(fs.readFileSync(path.join(root, 'data', 'install-id'), 'utf8')).toBe(`${id}\n`);
  });

  it('creates a canonical lowercase UUID with private permissions', () => {
    const root = makeRoot();
    const uppercase = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';

    const result = runInstallId(root, uppercase);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(uppercase.toLowerCase());
    const installPath = path.join(root, 'data', 'install-id');
    expect(fs.readFileSync(installPath, 'utf8')).toBe(uppercase.toLowerCase());
    expect(fs.statSync(installPath).mode & 0o777).toBe(0o600);
  });

  it('leaves an invalid existing value untouched and fails setup before diagnostics', () => {
    const root = makeRoot();
    const installPath = path.join(root, 'data', 'install-id');
    const curlMarker = path.join(root, 'curl-called');
    fs.mkdirSync(path.dirname(installPath));
    fs.writeFileSync(installPath, 'INVALID-INSTALL-ID\n');
    fs.writeFileSync(path.join(root, 'fake-bin', 'curl'), `#!/bin/sh\ntouch ${JSON.stringify(curlMarker)}\n`, {
      mode: 0o755,
    });

    const result = spawnSync('bash', ['-c', 'source "$DIAGNOSTICS_SH"; ph_event setup_start'], {
      encoding: 'utf8',
      env: shellEnvironment(root, { NANOCLAW_TEST_UUID: '22222222-2222-4222-8222-222222222222' }),
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('could not create or validate data/install-id');
    expect(fs.readFileSync(installPath, 'utf8')).toBe('INVALID-INSTALL-ID\n');
    expect(fs.existsSync(curlMarker)).toBe(false);
  });

  it.each([undefined, '1'])('creates identity without network telemetry (legacy flag=%s)', (flag) => {
    const root = makeRoot();
    const id = '22222222-2222-4222-8222-222222222222';
    const marker = path.join(root, 'curl-called');
    fs.writeFileSync(path.join(root, 'fake-bin', 'curl'), '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o755 });
    const result = spawnSync('bash', ['-c', 'source "$DIAGNOSTICS_SH"; ph_event setup_start; wait'], {
      encoding: 'utf8',
      env: shellEnvironment(root, { NANOCLAW_TEST_UUID: id, NANOCLAW_NO_DIAGNOSTICS: flag }),
    });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(path.join(root, 'data', 'install-id'), 'utf8')).toBe(id);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('concurrent creators converge on one complete UUID', async () => {
    const root = makeRoot();
    const candidates = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
      '55555555-5555-4555-8555-555555555555',
      '66666666-6666-4666-8666-666666666666',
    ];

    const ids = await Promise.all(candidates.map((candidate) => runInstallIdAsync(root, candidate)));
    expect(new Set(ids).size).toBe(1);
    expect(candidates).toContain(ids[0]);
    expect(fs.readFileSync(path.join(root, 'data', 'install-id'), 'utf8')).toBe(ids[0]);
  });
});
