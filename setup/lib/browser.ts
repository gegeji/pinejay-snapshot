import { spawn } from 'child_process';

import * as p from '@clack/prompts';

import { ensureAnswer } from './runner.js';

export function openUrl(url: string): void {
  try {
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(cmd, [url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

export async function confirmThenOpen(url: string, message = 'Press Enter to open your browser'): Promise<void> {
  ensureAnswer(
    await p.confirm({
      message,
      initialValue: true,
    }),
  );
  openUrl(url);
}
