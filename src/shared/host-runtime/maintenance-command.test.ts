import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireHostMaintenanceLease } from './maintenance-lock.js';
import {
  HOST_MAINTENANCE_CHANNELS,
  parseHostMaintenanceOperationJson,
  resolveHostMaintenanceWorker,
  runHostMaintenanceOperation,
  sanitizedMaintenanceEnvironment,
} from './maintenance-command.js';

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const roots: string[] = [];
const { packageManager } = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));

vi.setConfig({ testTimeout: 15_000 });
beforeEach(() => vi.stubEnv('COREPACK_ENABLE_NETWORK', '0'));

function prepareProjectRoot(
  buildScript = 'true',
  modules = path.join(process.cwd(), 'node_modules'),
): { root: string; launcher: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-maintenance-command-')));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'install-id'), `${INSTALL_ID}\n`);
  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'verifyDepsBeforeRun: false\n');
  fs.symlinkSync(modules, path.join(root, 'node_modules'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.symlinkSync(path.join(process.cwd(), 'src'), path.join(root, 'src'));
  for (const script of ['launch-host-maintenance-command.ts', 'run-host-maintenance-command.ts']) {
    fs.copyFileSync(path.join(process.cwd(), 'scripts', script), path.join(root, 'scripts', script));
  }
  const launcher = path.join(root, 'scripts', 'launch-host-maintenance-command.ts');
  fs.writeFileSync(
    path.join(root, 'package.json'),
    `${JSON.stringify({ type: 'module', packageManager, scripts: { build: buildScript } })}\n`,
  );
  return { root, launcher };
}

function setBuildScript(root: string, buildScript: string): void {
  fs.writeFileSync(
    path.join(root, 'package.json'),
    `${JSON.stringify({ type: 'module', packageManager, scripts: { build: buildScript } })}\n`,
  );
}

function runBuildLauncher(root: string, launcher: string, timeout = 10_000) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', launcher, '--project-root', root, '--operation-json', JSON.stringify({ kind: 'build' })],
    { cwd: process.cwd(), encoding: 'utf8', timeout },
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('private Host maintenance command', () => {
  it('does not rewrite linked dependencies when HOME and the pnpm store differ', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-linked-deps-'));
    roots.push(sandbox);
    const modules = path.join(sandbox, 'node_modules');
    fs.mkdirSync(path.join(modules, '.pnpm'), { recursive: true });
    fs.symlinkSync(fs.realpathSync(path.join(process.cwd(), 'node_modules', 'tsx')), path.join(modules, 'tsx'));
    const metadata = ['.modules.yaml', '.pnpm/lock.yaml'];
    for (const file of metadata) {
      fs.copyFileSync(path.join(process.cwd(), 'node_modules', file), path.join(modules, file));
    }
    const before = metadata.map((file) => fs.readFileSync(path.join(modules, file), 'utf8'));
    const { root, launcher } = prepareProjectRoot('node -e "console.log(\'fixture-build-ran\')"', modules);
    const home = path.join(sandbox, 'home');
    fs.mkdirSync(home);
    vi.stubEnv('COREPACK_HOME', process.env.COREPACK_HOME ?? path.join(os.homedir(), '.cache', 'node', 'corepack'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('PNPM_CONFIG_STORE_DIR', path.join(sandbox, 'different-store'));

    const result = runBuildLauncher(root, launcher, 20_000);

    for (const [index, file] of metadata.entries()) {
      const after = fs.existsSync(path.join(modules, file)) ? fs.readFileSync(path.join(modules, file), 'utf8') : null;
      expect(after === before[index], `${file} changed during pnpm run\n${result.stdout}\n${result.stderr}`).toBe(true);
    }
    expect(result.status, `${result.error}\n${result.signal}\n${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('fixture-build-ran');
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
  }, 30_000);

  it('replaces caller PATH and interpreter startup hooks with the fixed maintenance lookup path', () => {
    const env = sanitizedMaintenanceEnvironment({
      PATH: '/tmp/shadow-bin',
      NODE_OPTIONS: '--import=/tmp/preload.mjs',
      NODE_PATH: '/tmp/modules',
      BASH_ENV: '/tmp/bash-env',
      ENV: '/tmp/sh-env',
      KEEP_ME: 'yes',
    });

    expect(env.PATH).not.toContain('/tmp/shadow-bin');
    expect(env.PATH?.split(path.delimiter)).toContain(path.dirname(fs.realpathSync(process.execPath)));
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.NODE_PATH).toBeUndefined();
    expect(env.BASH_ENV).toBeUndefined();
    expect(env.ENV).toBeUndefined();
    expect(env.KEEP_ME).toBe('yes');
  });

  it('removes Node preload variables before the outer launcher interpreter starts', async () => {
    const { root } = prepareProjectRoot();
    const marker = path.join(root, 'preload-detached-writer.txt');
    const delayedWriter = `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'late\\n'),250)`;
    const preload = [
      `import { spawn } from 'node:child_process';`,
      `const child=spawn(process.execPath,['-e',${JSON.stringify(delayedWriter)}],{cwd:${JSON.stringify(os.tmpdir())},detached:true,stdio:'ignore'});`,
      `child.unref();`,
    ].join('');
    const previous = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--import=data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`;
    try {
      runHostMaintenanceOperation(root, { kind: 'build' });
    } finally {
      if (previous === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous;
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
  });

  it('runs the writer as a member of a private group and releases only after it exits', () => {
    const { root, launcher } = prepareProjectRoot();
    const marker = path.join(root, 'writer.json');
    const writer = `const fs=require('fs'),cp=require('child_process');const pid=process.pid;const pgid=Number(cp.execFileSync('ps',['-o','pgid=','-p',String(pid)],{encoding:'utf8'}).trim());fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid,pgid}));`;
    setBuildScript(root, `${JSON.stringify(process.execPath)} -e ${JSON.stringify(writer)}`);

    const result = runBuildLauncher(root, launcher);

    expect(result.status, result.stderr).toBe(0);
    const identity = JSON.parse(fs.readFileSync(marker, 'utf8')) as { pid: number; pgid: number };
    expect(identity.pgid).not.toBe(process.pid);
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
  }, 15_000);

  it('waits for an observed grandchild after its wrapper is killed', () => {
    const { root, launcher } = prepareProjectRoot();
    const writerPidFile = path.join(root, 'writer.pid');
    const writerFinished = path.join(root, 'writer-finished.json');
    const writer = `const fs=require('fs');setTimeout(()=>fs.writeFileSync(${JSON.stringify(writerFinished)},JSON.stringify({lockHeld:fs.existsSync(${JSON.stringify(path.join(root, 'data', 'host-runtime.lock'))})})),800);`;
    const wrapper = [
      `const fs = require('fs');`,
      `const { spawn } = require('child_process');`,
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], { stdio: 'ignore' });`,
      `fs.writeFileSync(${JSON.stringify(writerPidFile)}, String(child.pid));`,
      `setTimeout(() => process.kill(process.pid, 'SIGKILL'), 100);`,
      `setInterval(() => {}, 1000);`,
    ].join('');
    setBuildScript(root, `${JSON.stringify(process.execPath)} -e ${JSON.stringify(wrapper)}`);

    const startedAt = Date.now();
    const result = runBuildLauncher(root, launcher);
    const writerPid = Number(fs.readFileSync(writerPidFile, 'utf8'));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/(?:exited from SIGKILL|failed with exit 137)/);
    expect(writerPid).toBeGreaterThan(0);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(700);
    expect(JSON.parse(fs.readFileSync(writerFinished, 'utf8'))).toEqual({ lockHeld: true });
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
    const lease = acquireHostMaintenanceLease(root);
    expect(lease.release()).toBe(true);
  }, 15_000);

  it('waits for an observed detached writer after its successful wrapper exits', () => {
    const { root, launcher } = prepareProjectRoot();
    const writerPidFile = path.join(root, 'detached-writer.pid');
    const wrapper = [
      `const fs = require('fs');`,
      `const { spawn } = require('child_process');`,
      `const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 800)'], { cwd: process.cwd(), detached: true, stdio: 'ignore' });`,
      `child.unref();`,
      `fs.writeFileSync(${JSON.stringify(writerPidFile)}, String(child.pid));`,
    ].join('');
    setBuildScript(root, `${JSON.stringify(process.execPath)} -e ${JSON.stringify(wrapper)}`);

    const startedAt = Date.now();
    const result = runBuildLauncher(root, launcher);
    const writerPid = Number(fs.readFileSync(writerPidFile, 'utf8'));
    expect(result.status, result.stderr).toBe(0);
    expect(writerPid).toBeGreaterThan(0);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(700);
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
  }, 15_000);

  it('never releases the lease while a detached cwd-/tmp child with the capability is still writing', () => {
    const { root, launcher } = prepareProjectRoot();
    const marker = path.join(root, 'delayed-detached-writer.txt');
    const delayedWriter = [
      `const fs = require('fs');`,
      `setTimeout(() => fs.writeFileSync(${JSON.stringify(marker)}, 'finished\\n'), 5000);`,
    ].join('');
    const wrapper = [
      `const { spawn } = require('child_process');`,
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(delayedWriter)}], { cwd: ${JSON.stringify(os.tmpdir())}, detached: true, stdio: 'ignore' });`,
      `child.unref();`,
    ].join('');
    setBuildScript(root, `${JSON.stringify(process.execPath)} -e ${JSON.stringify(wrapper)}`);

    const result = runBuildLauncher(root, launcher, 20_000);
    const lockRetained = fs.existsSync(path.join(root, 'data', 'host-runtime.lock'));

    if (result.status === 0) {
      expect(fs.readFileSync(marker, 'utf8')).toBe('finished\n');
      expect(lockRetained).toBe(false);
    } else {
      expect(result.stderr).toContain('Host maintenance lease was retained');
      expect(lockRetained).toBe(true);
    }
  }, 30_000);

  it('keeps waiting for an observed child after it detaches, leaves the checkout and clears its environment', () => {
    const { root, launcher } = prepareProjectRoot();
    const marker = path.join(root, 'observed-env-cleared-writer.txt');
    const delayedWriter = [
      `const fs = require('fs');`,
      `setTimeout(() => fs.writeFileSync(${JSON.stringify(marker)}, 'finished\\n'), 5000);`,
    ].join('');
    const wrapper = [
      `const { spawn } = require('child_process');`,
      `const child = spawn('/usr/bin/env', ['-i', process.execPath, '-e', ${JSON.stringify(delayedWriter)}], { cwd: ${JSON.stringify(os.tmpdir())}, detached: true, stdio: 'ignore' });`,
      `child.unref();`,
      `setTimeout(() => {}, 400);`,
    ].join('');
    setBuildScript(root, `${JSON.stringify(process.execPath)} -e ${JSON.stringify(wrapper)}`);

    const result = runBuildLauncher(root, launcher, 20_000);

    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(marker, 'utf8')).toBe('finished\n');
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
  }, 30_000);

  it('rejects unknown and over-specified operations before invoking a launcher', () => {
    const { root } = prepareProjectRoot();
    let launches = 0;
    const execute = () => {
      launches += 1;
    };
    expect(() => runHostMaintenanceOperation(root, { kind: 'shell' } as never, execute)).toThrow(
      /Unsupported Host maintenance operation/,
    );
    expect(() => runHostMaintenanceOperation(root, { kind: 'build', command: 'true' } as never, execute)).toThrow(
      /fields are invalid/,
    );
    expect(launches).toBe(0);
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
  });

  it('maps every operation to an exact canonical worker and never accepts executable argv', () => {
    const { root } = prepareProjectRoot();
    fs.writeFileSync(path.join(root, 'scripts', 'install-channel.ts'), '// fixture worker\n');
    const pnpmEntry = fs.realpathSync(path.join(path.dirname(fs.realpathSync(process.execPath)), 'pnpm'));
    expect(resolveHostMaintenanceWorker(root, { kind: 'build' })).toEqual({
      command: process.execPath,
      args: [pnpmEntry, 'run', 'build'],
    });
    expect(
      resolveHostMaintenanceWorker(root, {
        kind: 'channel-install',
        channel: 'telegram',
        persistEnv: true,
      }),
    ).toEqual({
      command: process.execPath,
      args: [
        '--import',
        'tsx',
        path.join(root, 'scripts', 'install-channel.ts'),
        '--project-root',
        root,
        '--channel',
        'telegram',
        '--private-worker',
        '--persist-env',
      ],
    });
    expect(HOST_MAINTENANCE_CHANNELS).toContain('wechat');
    expect(() => parseHostMaintenanceOperationJson('{"kind":"channel-uninstall","channel":"wechat"}')).toThrow(
      /remove-wechat/,
    );
    expect(() => parseHostMaintenanceOperationJson('{"kind":"build","args":["sh"]}')).toThrow(/fields are invalid/);
  });
});
