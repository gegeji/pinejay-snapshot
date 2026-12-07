import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { stopBrowser } from './children.js';

it('waits for the browser to flush its profile on SIGTERM', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'browser-flush-'));
  const file = path.join(directory, 'profile');
  const child = spawn(process.execPath, [
    '-e',
    `
    process.on('SIGTERM', () => setTimeout(() => {
      require('node:fs').writeFileSync(process.argv[1], 'saved');
      process.exit(0);
    }, 50));
    process.stdout.write('ready');
    setInterval(() => {}, 1000);
  `,
    file,
  ]);
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });
    await stopBrowser(child);
    expect(child.exitCode).toBe(0);
    expect(await readFile(file, 'utf8')).toBe('saved');
  } finally {
    child.kill('SIGKILL');
    await rm(directory, { recursive: true, force: true });
  }
});
