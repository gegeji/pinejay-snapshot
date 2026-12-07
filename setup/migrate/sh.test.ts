import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { sh } from './sh.js';

const created: string[] = [];

afterEach(() => {
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-sh-'));
  created.push(dir);
  return dir;
}

describe('sh', () => {
  it('returns trimmed stdout', () => {
    expect(sh('printf "  value  \\n"', tmpDir())).toBe('value');
  });

  it('runs in the requested working directory', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'marker.txt'), '');
    expect(sh('ls', dir)).toBe('marker.txt');
  });

  it('returns an empty string when the command exits non-zero', () => {
    expect(sh('exit 3', tmpDir())).toBe('');
  });

  it('returns an empty string when the command does not exist', () => {
    expect(sh('nanoclaw_no_such_binary_xyz', tmpDir())).toBe('');
  });

  it('does not throw when the working directory is missing', () => {
    expect(sh('pwd', path.join(os.tmpdir(), 'nanoclaw-sh-missing-dir'))).toBe('');
  });

  it('keeps stderr out of the returned value', () => {
    expect(sh('printf out; printf err >&2', tmpDir())).toBe('out');
  });
});
