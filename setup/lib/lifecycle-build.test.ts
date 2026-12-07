import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  acquireHostMaintenanceLease,
  createHostMaintenanceCapability,
} from '../../src/shared/host-runtime/maintenance-lock.js';
import { MAINTENANCE_CAPABILITY_ENV } from '../../src/shared/host-runtime/process-identity.js';

const repositoryRoot = process.cwd();
const lifecycleScript = path.join(repositoryRoot, 'setup', 'lib', 'lifecycle-build.sh');
const maintenanceModuleUrl = pathToFileURL(
  path.join(repositoryRoot, 'src', 'host-runtime', 'maintenance-lock.ts'),
).href;
const installId = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const roots: string[] = [];
let privateScriptSequence = 0;

vi.setConfig({ testTimeout: 30_000 });

function runPrivateBash(root: string, body: string, env: NodeJS.ProcessEnv) {
  const scriptPath = path.join(root, `private-test-${privateScriptSequence++}.sh`);
  fs.writeFileSync(scriptPath, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const options: SpawnSyncOptionsWithStringEncoding & { detached?: boolean } = {
    encoding: 'utf8',
    detached: true,
    env: { ...env, [MAINTENANCE_CAPABILITY_ENV]: createHostMaintenanceCapability() },
  };
  return spawnSync('/bin/bash', [scriptPath], options);
}

function makeRoot(options: { hostEntry?: boolean; controlEntry?: boolean; stopExit?: number } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-lifecycle-build-'));
  roots.push(root);
  if (options.hostEntry || options.controlEntry) {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'install-id'), `${installId}\n`);
  }
  if (options.hostEntry) {
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'index.js'), '');
  }
  if (options.controlEntry) {
    fs.mkdirSync(path.join(root, 'dist', 'host-runtime'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'host-runtime', 'control-cli.js'), '');
  }
  fs.writeFileSync(
    path.join(root, 'stop.sh'),
    `#!/usr/bin/env bash\nprintf 'stop\\n' >> "$STOP_MARKER"\nexit \${STOP_EXIT:-0}\n`,
    { mode: 0o755 },
  );
  return root;
}

function runPreparation(root: string, stopExit = 0) {
  const buildMarker = path.join(root, 'build-called');
  const stopMarker = path.join(root, 'stop-called');
  const result = runPrivateBash(
    root,
    'set -euo pipefail; source "$LIFECYCLE_SCRIPT"; nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT"; printf build > "$BUILD_MARKER"',
    {
      ...process.env,
      LIFECYCLE_SCRIPT: lifecycleScript,
      PROJECT_ROOT: root,
      BUILD_MARKER: buildMarker,
      STOP_MARKER: stopMarker,
      STOP_EXIT: String(stopExit),
      NANOCLAW_LIFECYCLE_NODE: process.execPath,
      NANOCLAW_PRIVATE_MAINTENANCE: '1',
    },
  );
  return { result, buildMarker, stopMarker };
}

function runReleaseAfterHolderLoss(root: string) {
  const result = runPrivateBash(
    root,
    `set -euo pipefail
source "$LIFECYCLE_SCRIPT"
nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT"
kill -KILL "$NANOCLAW_LIFECYCLE_LEASE_PID"
sleep 0.05
if (cd "$NANOCLAW_LIFECYCLE_HELPER_ROOT" && "$NANOCLAW_LIFECYCLE_NODE" --import tsx --input-type=module -e '
  const { acquireHostMaintenanceLease } = await import(process.env.MAINTENANCE_MODULE_URL);
  try {
    const lease = acquireHostMaintenanceLease(process.argv[1]);
    lease.release();
    process.exit(9);
  } catch {
    process.exit(0);
  }
' "$PROJECT_ROOT"); then printf 'blocked-'; else printf 'unsafe-'; fi
if nanoclaw_release_lifecycle_build; then printf started; else printf refused; fi`,
    {
      ...process.env,
      LIFECYCLE_SCRIPT: lifecycleScript,
      PROJECT_ROOT: root,
      STOP_MARKER: path.join(root, 'stop-called'),
      MAINTENANCE_MODULE_URL: maintenanceModuleUrl,
      NANOCLAW_LIFECYCLE_NODE: process.execPath,
      NANOCLAW_PRIVATE_MAINTENANCE: '1',
    },
  );
  return result;
}

function runLeaseIdentity(root: string) {
  return runPrivateBash(
    root,
    `set -euo pipefail
source "$LIFECYCLE_SCRIPT"
nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT"
"$NANOCLAW_LIFECYCLE_NODE" -e '
  const fs = require("fs");
  const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write([value.holderPid, value.ownerPid, value.identity.pid].join(":"));
' "$NANOCLAW_LIFECYCLE_LEASE_DIR/ready.json"
printf ':%s:%s' "$NANOCLAW_LIFECYCLE_LEASE_PID" "$$"
nanoclaw_release_lifecycle_build`,
    {
      ...process.env,
      LIFECYCLE_SCRIPT: lifecycleScript,
      PROJECT_ROOT: root,
      STOP_MARKER: path.join(root, 'stop-called'),
      NANOCLAW_LIFECYCLE_NODE: process.execPath,
      NANOCLAW_PRIVATE_MAINTENANCE: '1',
    },
  );
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('lifecycle build preparation', () => {
  it('allows a fresh build only when neither compiled entry exists', () => {
    const root = makeRoot();
    const { result, buildMarker, stopMarker } = runPreparation(root);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('Fresh install');
    expect(fs.existsSync(buildMarker)).toBe(true);
    expect(fs.existsSync(stopMarker)).toBe(false);
    expect(fs.readFileSync(path.join(root, 'data', 'install-id'), 'utf8')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
  });

  it('runs the outgoing controller exactly once before allowing a build', () => {
    const root = makeRoot({ hostEntry: true, controlEntry: true });
    const { result, buildMarker, stopMarker } = runPreparation(root);

    expect(result.status).toBe(0);
    expect(fs.readFileSync(stopMarker, 'utf8')).toBe('stop\n');
    expect(fs.existsSync(buildMarker)).toBe(true);
  });

  it('does not build when stop or stopped-state verification fails', () => {
    const root = makeRoot({ hostEntry: true, controlEntry: true });
    const { result, buildMarker, stopMarker } = runPreparation(root, 23);

    expect(result.status).toBe(1);
    expect(fs.readFileSync(stopMarker, 'utf8')).toBe('stop\n');
    expect(fs.existsSync(buildMarker)).toBe(false);
    expect(result.stderr).toContain('refusing to overwrite dist/');
  });

  it('runs the Stage 4d source proof before allowing a controller-less Host build', () => {
    const root = makeRoot({ hostEntry: true });
    const { result, buildMarker, stopMarker } = runPreparation(root);

    expect(result.status).toBe(0);
    expect(fs.existsSync(buildMarker)).toBe(true);
    expect(fs.readFileSync(stopMarker, 'utf8')).toBe('stop\n');
    expect(result.stderr).toContain('Stage 4d -> 4e zero-state proof');
  });

  it('refuses to continue when the maintenance holder dies before explicit release', () => {
    const root = makeRoot({ hostEntry: true, controlEntry: true });
    const result = runReleaseAfterHolderLoss(root);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('lease holder is not running');
  });

  it('uses the direct Node child as holder while the installer process owns the lock', () => {
    const root = makeRoot({ hostEntry: true, controlEntry: true });
    const result = runLeaseIdentity(root);

    expect(result.status).toBe(0);
    const [holderPid, ownerPid, identityPid, directChildPid, installerPid] = result.stdout.split(':');
    expect(holderPid).toBe(directChildPid);
    expect(ownerPid).toBe(installerPid);
    expect(identityPid).toBe(installerPid);
    expect(holderPid).not.toBe(ownerPid);
  });

  it('stops the installer before its next write when lock ownership changes', () => {
    const root = makeRoot({ hostEntry: true, controlEntry: true });
    const marker = path.join(root, 'write-after-owner-loss');
    const result = runPrivateBash(
      root,
      `set -euo pipefail
source "$LIFECYCLE_SCRIPT"
nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT"
"$NANOCLAW_LIFECYCLE_NODE" -e '
  const fs = require("fs");
  const path = require("path");
  const owner = path.join(process.argv[1], "data", "host-runtime.lock", "owner.json");
  const value = JSON.parse(fs.readFileSync(owner, "utf8"));
  fs.writeFileSync(owner, JSON.stringify({ ...value, startNonce: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" }) + "\\n");
' "$PROJECT_ROOT"
printf unsafe > "$WRITE_MARKER"`,
      {
        ...process.env,
        LIFECYCLE_SCRIPT: lifecycleScript,
        PROJECT_ROOT: root,
        STOP_MARKER: path.join(root, 'stop-called'),
        WRITE_MARKER: marker,
        NANOCLAW_LIFECYCLE_NODE: process.execPath,
        NANOCLAW_PRIVATE_MAINTENANCE: '1',
      },
    );

    expect(result.status).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(result.stderr).toMatch(/ownership changed|lease holder exited unexpectedly/);
  });

  it('stops the installer when the lock directory is replaced with an identical owner record', () => {
    const root = makeRoot({ hostEntry: true, controlEntry: true });
    const marker = path.join(root, 'write-after-generation-loss');
    const result = runPrivateBash(
      root,
      `set -euo pipefail
source "$LIFECYCLE_SCRIPT"
nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT"
"$NANOCLAW_LIFECYCLE_NODE" -e '
  const fs = require("fs");
  const path = require("path");
  const lock = path.join(process.argv[1], "data", "host-runtime.lock");
  const saved = lock + ".saved";
  fs.renameSync(lock, saved);
  fs.mkdirSync(lock);
  fs.copyFileSync(path.join(saved, "owner.json"), path.join(lock, "owner.json"));
' "$PROJECT_ROOT"
printf unsafe > "$WRITE_MARKER"`,
      {
        ...process.env,
        LIFECYCLE_SCRIPT: lifecycleScript,
        PROJECT_ROOT: root,
        STOP_MARKER: path.join(root, 'stop-called'),
        WRITE_MARKER: marker,
        NANOCLAW_LIFECYCLE_NODE: process.execPath,
        NANOCLAW_PRIVATE_MAINTENANCE: '1',
      },
    );

    expect(result.status).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(result.stderr).toMatch(/directory generation changed|lease holder exited unexpectedly/);
  });

  it('inherits the lease assertion into nested functions before their next mutation', () => {
    const root = makeRoot({ hostEntry: true, controlEntry: true });
    const marker = path.join(root, 'nested-function-write');
    const result = runPrivateBash(
      root,
      `set -euo pipefail
source "$LIFECYCLE_SCRIPT"
nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT"
replace_lock_then_write() {
  "$NANOCLAW_LIFECYCLE_NODE" -e '
    const fs = require("fs");
    const path = require("path");
    const lock = path.join(process.argv[1], "data", "host-runtime.lock");
    const saved = lock + ".saved";
    fs.renameSync(lock, saved);
    fs.symlinkSync(saved, lock);
  ' "$PROJECT_ROOT"
  printf unsafe > "$WRITE_MARKER"
}
replace_lock_then_write`,
      {
        ...process.env,
        LIFECYCLE_SCRIPT: lifecycleScript,
        PROJECT_ROOT: root,
        STOP_MARKER: path.join(root, 'stop-called'),
        WRITE_MARKER: marker,
        NANOCLAW_LIFECYCLE_NODE: process.execPath,
        NANOCLAW_PRIVATE_MAINTENANCE: '1',
      },
    );

    expect(result.status).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(result.stderr).toMatch(
      /directory generation changed|lock path is not an ordinary directory|lease holder exited unexpectedly/,
    );
  });

  it('inherits the lease assertion into subshells before their next mutation', () => {
    const root = makeRoot({ hostEntry: true, controlEntry: true });
    const marker = path.join(root, 'subshell-write');
    const result = runPrivateBash(
      root,
      `set -euo pipefail
source "$LIFECYCLE_SCRIPT"
nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT"
(
  kill -KILL "$NANOCLAW_LIFECYCLE_LEASE_PID"
  sleep 0.05
  printf unsafe > "$WRITE_MARKER"
)`,
      {
        ...process.env,
        LIFECYCLE_SCRIPT: lifecycleScript,
        PROJECT_ROOT: root,
        STOP_MARKER: path.join(root, 'stop-called'),
        WRITE_MARKER: marker,
        NANOCLAW_LIFECYCLE_NODE: process.execPath,
        NANOCLAW_PRIVATE_MAINTENANCE: '1',
      },
    );

    expect(result.status).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(result.stderr).toMatch(/lease holder is not running|lease holder exited unexpectedly/);
  });

  it('does not baseline-ignore a capability child detached before lease acquisition', () => {
    const root = makeRoot();
    const marker = path.join(root, 'pre-acquire-writer.txt');
    const delayedWriter = `const fs=require('fs');setTimeout(()=>fs.writeFileSync(process.argv[1],'finished\\n'),250);`;
    const preAcquire = [
      `const {spawn}=require('child_process');`,
      `const child=spawn(process.execPath,['-e',${JSON.stringify(delayedWriter)},process.argv[1]],{cwd:${JSON.stringify(os.tmpdir())},detached:true,stdio:'ignore'});`,
      `child.unref();`,
    ].join('');
    const result = runPrivateBash(
      root,
      `set -euo pipefail
"$NANOCLAW_LIFECYCLE_NODE" -e "$PRE_ACQUIRE" "$WRITER_MARKER"
source "$LIFECYCLE_SCRIPT"
nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT"
nanoclaw_release_lifecycle_build`,
      {
        ...process.env,
        LIFECYCLE_SCRIPT: lifecycleScript,
        PROJECT_ROOT: root,
        STOP_MARKER: path.join(root, 'stop-called'),
        NANOCLAW_LIFECYCLE_NODE: process.execPath,
        NANOCLAW_PRIVATE_MAINTENANCE: '1',
        PRE_ACQUIRE: preAcquire,
        WRITER_MARKER: marker,
      },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(marker, 'utf8')).toBe('finished\n');
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
  }, 25_000);

  it('retains the shell lease when a killed wrapper leaves a grandchild writer alive', async () => {
    const root = makeRoot();
    const writerPidFile = path.join(root, 'writer.pid');
    const wrapperSource = [
      `const fs = require('fs');`,
      `const { spawn } = require('child_process');`,
      `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
      `fs.writeFileSync(process.argv[1], String(child.pid));`,
      `setTimeout(() => process.kill(process.pid, 'SIGKILL'), 100);`,
      `setInterval(() => {}, 1000);`,
    ].join('');
    const result = runPrivateBash(
      root,
      `set -euo pipefail
source "$LIFECYCLE_SCRIPT"
nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT"
"$NANOCLAW_LIFECYCLE_NODE" -e "$WRAPPER_SOURCE" "$WRITER_PID_FILE"`,
      {
        ...process.env,
        LIFECYCLE_SCRIPT: lifecycleScript,
        PROJECT_ROOT: root,
        STOP_MARKER: path.join(root, 'stop-called'),
        NANOCLAW_LIFECYCLE_NODE: process.execPath,
        NANOCLAW_PRIVATE_MAINTENANCE: '1',
        WRAPPER_SOURCE: wrapperSource,
        WRITER_PID_FILE: writerPidFile,
      },
    );
    const writerPid = Number(fs.readFileSync(writerPidFile, 'utf8'));
    try {
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('lease holder exited unexpectedly');
      expect(() => process.kill(writerPid, 0)).not.toThrow();
      expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(true);
      expect(() => acquireHostMaintenanceLease(root)).toThrow('already running');
    } finally {
      try {
        process.kill(writerPid, 'SIGKILL');
      } catch {}
    }

    let reclaimed = false;
    for (let attempt = 0; attempt < 100 && !reclaimed; attempt += 1) {
      try {
        const lease = acquireHostMaintenanceLease(root);
        expect(lease.release()).toBe(true);
        reclaimed = true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    expect(reclaimed).toBe(true);
  }, 30_000);
});

describe('setup build-script wiring', () => {
  it('routes every channel install helper through one complete maintenance transaction', () => {
    const manifestChannels = [
      'github',
      'resend',
      'wechat',
      'webex',
      'teams',
      'telegram',
      'matrix',
      'whatsapp-cloud',
      'linear',
      'imessage',
      'discord',
      'gchat',
    ];

    for (const channel of manifestChannels) {
      const filePath = path.join(repositoryRoot, 'setup', `install-${channel}.sh`);
      const source = fs.readFileSync(filePath, 'utf8');
      expect(source).not.toContain('setup/lib/lifecycle-build.sh');
      expect(source.match(/source "\$PROJECT_ROOT\/setup\/lib\/channel-install-entry\.sh"/g), filePath).toHaveLength(1);
      expect(source.match(new RegExp(`nanoclaw_run_channel_install ${channel} install "\\$@"`)), filePath).toHaveLength(
        1,
      );
      expect(source).not.toMatch(/git fetch|git show|pnpm install|pnpm run build|nanoclaw_release_lifecycle_build/);
      expect(source.match(/^\s*bash (?:"\$PROJECT_ROOT\/)?stop\.sh/gm) ?? [], filePath).toHaveLength(0);
    }

    const shared = fs.readFileSync(path.join(repositoryRoot, 'setup/lib/channel-install-entry.sh'), 'utf8');
    const stop = shared.indexOf('bash "$PROJECT_ROOT/stop.sh"');
    const protectedWorker = shared.indexOf('--maintenance-operation', stop);
    const verification = shared.indexOf('--preflight', protectedWorker);
    const persistentStart = shared.indexOf('bash start.sh >&2');
    expect(stop).toBeGreaterThan(-1);
    expect(protectedWorker).toBeGreaterThan(stop);
    expect(verification).toBeGreaterThan(protectedWorker);
    expect(persistentStart).toBeGreaterThan(verification);

    const worker = fs.readFileSync(path.join(repositoryRoot, 'scripts/install-channel.ts'), 'utf8');
    expect(worker).toContain(
      "runHostMaintenanceOperation(projectRoot, { kind: 'channel-install', channel, persistEnv })",
    );

    const whatsapp = fs.readFileSync(path.join(repositoryRoot, 'setup/install-whatsapp.sh'), 'utf8');
    const whatsappPrepare = whatsapp.indexOf('nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT" install-whatsapp "$@"');
    const whatsappWorker = whatsapp.indexOf('scripts/install-whatsapp-channel.ts', whatsappPrepare);
    const whatsappRelease = whatsapp.indexOf('nanoclaw_release_lifecycle_build');
    expect(whatsappPrepare).toBeGreaterThan(-1);
    expect(whatsappWorker).toBeGreaterThan(whatsappPrepare);
    expect(whatsappRelease).toBeGreaterThan(whatsappWorker);
  });

  it('keeps the combined WhatsApp setup writer under the same lifecycle contract', () => {
    const filePath = path.join(repositoryRoot, 'setup', 'add-whatsapp.sh');
    const source = fs.readFileSync(filePath, 'utf8');
    const preparation = source.indexOf('nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT"');
    const protectedWorker = source.indexOf('scripts/install-whatsapp-channel.ts', preparation);
    const release = source.indexOf('nanoclaw_release_lifecycle_build');
    const start = source.indexOf('bash start.sh');

    expect(preparation).toBeGreaterThanOrEqual(0);
    expect(protectedWorker).toBeGreaterThan(preparation);
    expect(release).toBeGreaterThan(protectedWorker);
    expect(start).toBe(-1);

    const worker = fs.readFileSync(path.join(repositoryRoot, 'scripts', 'install-whatsapp-channel.ts'), 'utf8');
    expect(worker).toContain("runPnpm(['run', 'build'])");
    expect(worker).toContain('MaintenanceFileTransaction');
  });
});
