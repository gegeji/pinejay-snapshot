import { spawn, execFile } from 'node:child_process';
import { rm, readFile, writeFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { systemdUserBusEnvironment } from '../../shared/host-lifecycle/systemd-user-bus.js';
import type { LoginRuntime } from './session.js';
import { log } from '../../shared/log.js';
import { serveClaudeToken } from './claude-token.js';

const exec = promisify(execFile);

const UNIT_LIMIT_MARGIN_SECONDS = 60;
/** `RuntimeMaxSec` counts from the unit's start, so the new limit runs from `startedAt` to the new expiry. */
export function extendUnitArgs(unit: string, startedAt: number, expiresAtMs: number): string[] {
  const seconds = Math.ceil((expiresAtMs - startedAt) / 1000) + UNIT_LIMIT_MARGIN_SECONDS;
  return ['--user', 'set-property', '--runtime', `${unit}.service`, `RuntimeMaxSec=${seconds}`];
}

export async function launchLinuxLogin(
  purpose: 'x' | 'claude',
  storageState: string | undefined,
  aiProxy?: string,
  saveClaudeToken?: (token: string) => void,
): Promise<LoginRuntime> {
  if (process.platform !== 'linux') throw new Error('login_linux_only');
  if (purpose === 'x' && !storageState) throw new Error('login_x_not_configured');
  const proxy = purpose === 'claude' ? aiProxy : undefined;
  if (proxy) {
    const url = new URL(proxy);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Error('login_proxy_invalid');
  }
  const unit = `nanoclaw-login-${randomBytes(8).toString('hex')}`;
  const startedAt = Date.now();
  const env = systemdUserBusEnvironment();
  const directory = path.join(env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid!()}`, unit);
  const worker = fileURLToPath(new URL('../../server-login/worker.js', import.meta.url));
  await access(worker);
  const executablePath = `${os.homedir()}/.local/bin:/usr/local/bin:/usr/bin:/bin`;
  const child = spawn(
    'systemd-run',
    [
      '--user',
      '--quiet',
      '--wait',
      '--collect',
      `--unit=${unit}`,
      '--property=MemoryMax=2G',
      '--property=CPUQuota=100%',
      '--property=RuntimeMaxSec=1800',
      '--property=TimeoutStopSec=8',
      '--property=KillMode=control-group',
      `--property=RuntimeDirectory=${unit}`,
      '--property=RuntimeDirectoryMode=0700',
      '--property=UMask=0077',
      '--property=StandardOutput=null',
      '--property=StandardError=null',
      `--setenv=PATH=${executablePath}`,
      `--working-directory=${process.cwd()}`,
      process.execPath,
      worker,
      directory,
      JSON.stringify({ purpose, storageState, proxy }),
    ],
    { stdio: 'ignore', env },
  );
  let ended = false;
  let closeCredentials: (() => Promise<void>) | undefined;
  const exited = new Promise<void>((resolve) => {
    const finish = () => {
      ended = true;
      resolve();
    };
    child.once('error', finish);
    child.once('exit', finish);
  });
  let stopping: Promise<void> | null = null;
  const stop = () =>
    (stopping ??= (async () => {
      await closeCredentials?.();
      await exec('systemctl', ['--user', 'stop', `${unit}.service`], { timeout: 15_000, env }).catch((error) => {
        if (!ended) throw error;
      });
      await exited;
      await rm(directory, { recursive: true, force: true });
    })());
  try {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && !ended) {
      const raw = await readFile(path.join(directory, 'ready.json'), 'utf8').catch(() => null);
      if (raw) {
        const ready = JSON.parse(raw) as { socketPath: string };
        if (ready.socketPath !== path.join(directory, 'web.sock')) throw new Error('login_start_failed');
        if (purpose === 'claude') {
          if (!saveClaudeToken) throw new Error('login_token_unavailable');
          closeCredentials = await serveClaudeToken(directory, saveClaudeToken);
        }
        return {
          endpoint: { socketPath: ready.socketPath },
          exited,
          stop,
          extend: (expiresAtMs) =>
            exec('systemctl', extendUnitArgs(unit, startedAt, expiresAtMs), {
              timeout: 15_000,
              env,
            }).then(
              () => undefined,
              (error: unknown) => {
                log.warn('Server login time limit could not be extended', {
                  errorType: error instanceof Error ? error.name : typeof error,
                });
                throw error;
              },
            ),
          account: async () => {
            const raw = await readFile(path.join(directory, 'account'), 'utf8').catch(() => null);
            const handle = raw?.trim();
            return handle && /^@\w{1,15}$/.test(handle) ? handle : null;
          },
          saveX: async () => {
            await writeFile(path.join(directory, 'save-request'), '', { mode: 0o600 });
            const until = Date.now() + 25_000;
            while (!ended && Date.now() < until) {
              const result = await readFile(path.join(directory, 'save-result'), 'utf8').catch(() => null);
              if (result) {
                await rm(path.join(directory, 'save-result'), { force: true });
                if (result !== 'ok') throw new Error('login_x_not_authenticated');
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 150));
            }
            throw new Error('login_save_failed');
          },
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error('login_start_failed');
  } catch (error) {
    await stop();
    throw error;
  }
}
