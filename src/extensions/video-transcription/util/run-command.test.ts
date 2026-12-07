import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { describe, expect, it, vi } from 'vitest';

import { runCommand } from './run-command.js';

function forceKillProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
  }
}

describe('runCommand', () => {
  it('waits for a SIGTERM-resistant child to be killed before rejecting', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-run-command-'));
    const pidFile = path.join(tempDir, 'pid');
    const controller = new AbortController();
    let childPid: number | undefined;
    const running = runCommand(
      process.execPath,
      [
        '-e',
        "process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)",
        pidFile,
      ],
      {
        signal: controller.signal,
        abortGraceMs: 30,
      },
    );

    try {
      await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true));
      childPid = Number(fs.readFileSync(pidFile, 'utf8'));

      controller.abort(new Error('shutdown requested by test'));

      await expect(running).rejects.toMatchObject({
        name: 'AbortError',
        cause: expect.objectContaining({ message: 'shutdown requested by test' }),
      });

      expect(() => process.kill(childPid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    } finally {
      controller.abort(new Error('test cleanup'));
      if (!childPid && fs.existsSync(pidFile)) childPid = Number(fs.readFileSync(pidFile, 'utf8'));
      forceKillProcessGroup(childPid);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('waits for a SIGTERM-resistant descendant after its direct child exits', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-run-command-tree-'));
    const descendantPidFile = path.join(tempDir, 'descendant-pid');
    const parentPidFile = path.join(tempDir, 'parent-pid');
    const controller = new AbortController();
    let parentPid: number | undefined;
    const descendantScript =
      "process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)";
    const parentScript =
      "require('node:fs').writeFileSync(process.argv[3],String(process.pid));require('node:child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{stdio:'ignore'});setInterval(()=>{},1000)";
    const running = runCommand(
      process.execPath,
      ['-e', parentScript, descendantScript, descendantPidFile, parentPidFile],
      {
        signal: controller.signal,
        abortGraceMs: 30,
      },
    );

    try {
      await vi.waitFor(() => {
        expect(fs.existsSync(parentPidFile)).toBe(true);
        expect(fs.existsSync(descendantPidFile)).toBe(true);
      });
      parentPid = Number(fs.readFileSync(parentPidFile, 'utf8'));
      const descendantPid = Number(fs.readFileSync(descendantPidFile, 'utf8'));
      controller.abort(new Error('tree shutdown requested by test'));

      await expect(running).rejects.toMatchObject({ name: 'AbortError' });
      expect(() => process.kill(descendantPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    } finally {
      controller.abort(new Error('test cleanup'));
      if (!parentPid && fs.existsSync(parentPidFile)) parentPid = Number(fs.readFileSync(parentPidFile, 'utf8'));
      forceKillProcessGroup(parentPid);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
