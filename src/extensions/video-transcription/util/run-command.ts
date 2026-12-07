import { spawn } from 'node:child_process';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunOptions {
  signal?: AbortSignal;
  abortGraceMs?: number;
}

export type CommandRunner = (command: string, args: string[], options?: CommandRunOptions) => Promise<CommandResult>;

export function runCommand(command: string, args: string[], options: CommandRunOptions = {}): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(createAbortError(options.signal));
      return;
    }

    const abortGraceMs = options.abortGraceMs ?? 1_000;
    if (!Number.isFinite(abortGraceMs) || abortGraceMs < 0) {
      reject(new Error('command abort grace must be a non-negative finite number'));
      return;
    }

    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let abortError: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let groupCheckTimer: NodeJS.Timeout | undefined;
    let leaderClosed = false;
    let settled = false;

    const removeAbortListener = () => options.signal?.removeEventListener('abort', abort);
    const settle = (work: () => void) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (groupCheckTimer) clearTimeout(groupCheckTimer);
      removeAbortListener();
      work();
    };
    const signalProcessGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
          stderr.push(Buffer.from(`\nfailed to send ${signal}: ${String(err)}`));
        }
      }
    };
    const processGroupExists = () => {
      if (!child.pid || process.platform === 'win32') return !leaderClosed;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    };
    const waitForCancelledProcessGroup = () => {
      if (!abortError || settled) return;
      if (leaderClosed && !processGroupExists()) {
        settle(() => reject(abortError!));
        return;
      }
      if (groupCheckTimer) return;
      groupCheckTimer = setTimeout(() => {
        groupCheckTimer = undefined;
        waitForCancelledProcessGroup();
      }, 10);
    };
    function abort(): void {
      if (abortError) return;
      abortError = createAbortError(options.signal!);
      signalProcessGroup('SIGTERM');
      killTimer = setTimeout(() => {
        signalProcessGroup('SIGKILL');
        waitForCancelledProcessGroup();
      }, abortGraceMs);
      waitForCancelledProcessGroup();
    }

    child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
    child.on('error', (err) => {
      if (!abortError) settle(() => reject(err));
    });
    child.on('close', (code) => {
      leaderClosed = true;
      if (abortError) {
        waitForCancelledProcessGroup();
        return;
      }
      settle(() => {
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
        });
      });
    });

    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
  });
}

function createAbortError(signal: AbortSignal): Error {
  const error = new Error('The command was aborted', { cause: signal.reason });
  error.name = 'AbortError';
  Object.assign(error, { code: 'ABORT_ERR' });
  return error;
}

export function summarize(value: string, fallback: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 200) || fallback;
}
