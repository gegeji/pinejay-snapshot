import { execSync, spawnSync } from 'child_process';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';

import { CONTAINER_RUNTIME_BIN } from '../src/core/container/container-runtime.js';
import { log } from '../src/shared/log.js';
import { commandExists, getPlatform } from './platform.js';
import { emitStatus } from './status.js';

export type RuntimeStatus = 'ok' | 'no-permission' | 'no-daemon' | 'other';

function isAppleContainer(): boolean {
  return CONTAINER_RUNTIME_BIN === 'container';
}

export function runtimeStatus(): RuntimeStatus {
  const args = isAppleContainer() ? ['system', 'status'] : ['info'];
  const res = spawnSync(CONTAINER_RUNTIME_BIN, args, { encoding: 'utf-8' });
  if (res.status === 0) return 'ok';
  const err = `${res.stderr ?? ''}\n${res.stdout ?? ''}`;
  if (/permission denied/i.test(err)) return 'no-permission';
  // The `apiserver` token appears in Apple Container's offline message
  // ("apiserver is not running"); the rest match Docker's daemon-down
  // strings. Catching both lets one branch route to "auto-start the
  // runtime" instead of bailing with `other`.
  if (/cannot connect|is the .* daemon running|no such file|apiserver/i.test(err)) return 'no-daemon';
  return 'other';
}

async function tryStartRuntime(): Promise<RuntimeStatus> {
  const platform = getPlatform();
  log.info('Container runtime not running — attempting to start', { platform, bin: CONTAINER_RUNTIME_BIN });

  try {
    if (isAppleContainer()) {
      execSync(`${CONTAINER_RUNTIME_BIN} system start`, { stdio: 'ignore' });
    } else if (platform === 'macos') {
      execSync('open -a Docker', { stdio: 'ignore' });
    } else if (platform === 'linux') {
      execSync('sudo systemctl start docker', { stdio: 'inherit' });
    } else {
      return 'other';
    }
  } catch (err) {
    log.warn('Start command failed', { err });
    return 'other';
  }

  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    const s = runtimeStatus();
    if (s === 'ok') {
      log.info('Container runtime is up');
      return 'ok';
    }
    if (s === 'no-permission') {
      log.info('Daemon up but socket not accessible (group membership)');
      return 'no-permission';
    }
  }
  log.warn('Container runtime did not become ready within 60s');
  return 'no-daemon';
}

function parseArgs(args: string[]): { runtime: string } {
  let runtime = CONTAINER_RUNTIME_BIN;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--runtime' && args[i + 1]) {
      runtime = args[i + 1];
      i++;
    }
  }
  return { runtime };
}

export async function run(args: string[]): Promise<void> {
  const projectRoot = process.cwd();
  const { runtime } = parseArgs(args);
  const image = 'nanoclaw-agent:latest';
  const isApple = isAppleContainer();

  if (!commandExists(CONTAINER_RUNTIME_BIN)) {
    if (isApple) {
      emitStatus('SETUP_CONTAINER', {
        RUNTIME: runtime,
        IMAGE: image,
        BUILD_OK: false,
        TEST_OK: false,
        STATUS: 'failed',
        ERROR: 'runtime_not_available',
        HINT: 'Apple Container CLI not found. Install from https://github.com/apple/container/releases or `brew install --cask container`.',
        LOG: 'logs/setup.log',
      });
      process.exit(2);
    }
    log.info('Docker not found — running setup/install-docker.sh');
    try {
      execSync('bash setup/install-docker.sh', { cwd: projectRoot, stdio: 'inherit' });
    } catch (err) {
      log.warn('install-docker.sh failed', { err });
    }
    if (!commandExists(CONTAINER_RUNTIME_BIN)) {
      emitStatus('SETUP_CONTAINER', {
        RUNTIME: runtime,
        IMAGE: image,
        BUILD_OK: false,
        TEST_OK: false,
        STATUS: 'failed',
        ERROR: 'runtime_not_available',
        LOG: 'logs/setup.log',
      });
      process.exit(2);
    }
  }

  {
    let status = runtimeStatus();
    if (status !== 'ok') {
      status = await tryStartRuntime();
    }

    if (status === 'no-permission' && getPlatform() === 'linux' && !isApple && commandExists('sg')) {
      log.info('Re-executing container step under `sg docker`');
      const res = spawnSync('sg', ['docker', '-c', 'pnpm exec tsx setup/index.ts --step container'], {
        cwd: projectRoot,
        stdio: 'inherit',
      });
      process.exit(res.status ?? 1);
    }

    if (status !== 'ok') {
      const error = status === 'no-permission' ? 'docker_group_not_active' : 'runtime_not_available';
      emitStatus('SETUP_CONTAINER', {
        RUNTIME: runtime,
        IMAGE: image,
        BUILD_OK: false,
        TEST_OK: false,
        STATUS: 'failed',
        ERROR: error,
        LOG: 'logs/setup.log',
      });
      process.exit(2);
    }
  }

  const buildArgs: string[] = [];
  try {
    const fs = await import('fs');
    const envPath = path.join(projectRoot, '.env');
    if (fs.existsSync(envPath)) {
      const match = fs.readFileSync(envPath, 'utf-8').match(/^INSTALL_CJK_FONTS=(.+)$/m);
      const val = match?.[1]
        .trim()
        .replace(/^["']|["']$/g, '')
        .toLowerCase();
      if (val === 'true') buildArgs.push('--build-arg', 'INSTALL_CJK_FONTS=true');
    }
  } catch {}

  let buildOk = false;
  log.info('Building container', { runtime: CONTAINER_RUNTIME_BIN, buildArgs });
  try {
    const cmd = [CONTAINER_RUNTIME_BIN, 'build', ...buildArgs, '-t', image, '.'];
    execSync(cmd.map((s) => (s.includes(' ') ? JSON.stringify(s) : s)).join(' '), {
      cwd: path.join(projectRoot, 'container'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    buildOk = true;
    log.info('Container build succeeded');
  } catch (err) {
    log.error('Container build failed', { err });
  }

  let testOk = false;
  if (buildOk) {
    log.info('Testing container');
    try {
      const output = execSync(`${CONTAINER_RUNTIME_BIN} run --rm --entrypoint /bin/echo ${image} "Container OK"`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      testOk = output.includes('Container OK');
      log.info('Container test result', { testOk });
    } catch {
      log.error('Container test failed');
    }
  }

  const status = buildOk && testOk ? 'success' : 'failed';

  emitStatus('SETUP_CONTAINER', {
    RUNTIME: CONTAINER_RUNTIME_BIN,
    IMAGE: image,
    BUILD_OK: buildOk,
    TEST_OK: testOk,
    STATUS: status,
    LOG: 'logs/setup.log',
  });

  if (status === 'failed') process.exit(1);
}
