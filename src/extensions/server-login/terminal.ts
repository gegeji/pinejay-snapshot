import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { LoginRuntime } from './session.js';

const exec = promisify(execFile);

export type TerminalHealth =
  | { state: 'running'; identity: string; windows: number; panes: number; deadPanes: number }
  | { state: 'missing' | 'unknown' };

export async function terminalHealth(): Promise<TerminalHealth> {
  if (process.platform !== 'linux') return { state: 'unknown' };
  try {
    const { stdout } = await exec('sudo', ['-n', '/usr/local/libexec/pinejay-terminal-status'], {
      timeout: 3000,
      maxBuffer: 4096,
    });
    const value = JSON.parse(stdout) as TerminalHealth;
    if (value.state === 'missing') return value;
    if (
      value.state !== 'running' ||
      !/^[a-f0-9]{32}:\d+:\d+:\d+$/.test(value.identity) ||
      ![value.windows, value.panes, value.deadPanes].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      value.windows < 1 ||
      value.panes < 1 ||
      value.deadPanes > value.panes
    )
      return { state: 'unknown' };
    return value;
  } catch {
    return { state: 'unknown' };
  }
}

export async function terminalRunning(
  purpose: 'terminal' | 'browser' | 'claude-desktop' = 'terminal',
): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  const { stdout } = await exec('/usr/bin/systemctl', [
    'show',
    '--property=ActiveState',
    '--value',
    `pinejay-${purpose}.service`,
  ]).catch((error: { code?: string | number }) => {
    if (error.code === 1) return { stdout: '' };
    throw error;
  });
  return stdout.trim() === 'active';
}

export async function launchTerminal(
  purpose: 'terminal' | 'claude-code' | 'claude-code-token' | 'browser' | 'claude-desktop' = 'terminal',
): Promise<LoginRuntime> {
  const name = purpose === 'claude-code' ? 'pinejay-claude-code-login' : `pinejay-${purpose}`;
  const unit = `${name}.service`;
  const directory = `/run/${name}`;
  if (process.platform !== 'linux') throw new Error('login_linux_only');
  await exec('sudo', ['-n', '/usr/bin/systemctl', 'start', unit], { timeout: 20_000 });
  let timer: NodeJS.Timeout | undefined;
  let finish!: () => void;
  const exited = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      if (timer) clearInterval(timer);
      await exec('sudo', ['-n', '/usr/bin/systemctl', 'stop', unit], { timeout: 20_000 });
      finish();
    })());
  try {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const { stdout } = await exec('/usr/bin/systemctl', ['show', '--property=ActiveState', '--value', unit]);
      if (!['active', 'activating'].includes(stdout.trim())) throw new Error('login_terminal_unavailable');
      const ready = await readFile(`${directory}/ready.json`, 'utf8').catch(() => null);
      if (ready) {
        const { port, credential, socketPath } = JSON.parse(ready) as {
          port?: number;
          credential?: string;
          socketPath?: string;
        };
        if (
          purpose !== 'terminal'
            ? socketPath !==
              (purpose === 'claude-code' || purpose === 'claude-code-token'
                ? '/run/pinejay-browser/web.sock'
                : `${directory}/web.sock`)
            : !Number.isInteger(port) || port! < 1 || port! > 65535 || !/^operator:[a-f0-9]{64}$/.test(credential ?? '')
        )
          throw new Error('login_terminal_unavailable');
        let checking = false;
        timer = setInterval(() => {
          if (checking) return;
          checking = true;
          void exec('/usr/bin/systemctl', ['show', '--property=ActiveState', '--value', unit])
            .then(
              ({ stdout: state }) => {
                if (state.trim() !== 'active') {
                  clearInterval(timer);
                  finish();
                }
              },
              () => undefined,
            )
            .finally(() => {
              checking = false;
            });
        }, 1000);
        timer.unref();
        return {
          endpoint:
            purpose !== 'terminal'
              ? { socketPath: socketPath! }
              : {
                  host: '127.0.0.1',
                  port: port!,
                  authorization: `Basic ${Buffer.from(credential!).toString('base64')}`,
                },
          stop,
          detach: () => {
            if (timer) clearInterval(timer);
          },
          exited,
          saveX: async () => {
            throw new Error('login_not_found');
          },
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error('login_terminal_unavailable');
  } catch (error) {
    if (purpose === 'claude-code' || purpose === 'claude-code-token') await stop();
    else if (timer) clearInterval(timer);
    throw error;
  }
}
