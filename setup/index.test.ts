import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

import { describe, it, expect } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..');
const TSX_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const INDEX_TS = path.join(REPO_ROOT, 'setup', 'index.ts');

function runIndex(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-setup-index-'));
  try {
    const res = spawnSync(TSX_BIN, [INDEX_TS, ...args], { cwd, encoding: 'utf-8' });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

describe('setup CLI dispatcher', () => {
  it('prints usage and exits 1 when --step is missing', () => {
    const { status, stderr } = runIndex([]);
    expect(status).toBe(1);
    expect(stderr).toContain('Usage: pnpm exec tsx setup/index.ts --step');
    expect(stderr).toContain('timezone');
  });

  it('prints usage and exits 1 when --step has no following value', () => {
    const { status, stderr } = runIndex(['--step']);
    expect(status).toBe(1);
    expect(stderr).toContain('Usage:');
  });

  it('rejects an unknown step name and lists the available ones', () => {
    const { status, stderr } = runIndex(['--step', 'not-a-real-step']);
    expect(status).toBe(1);
    expect(stderr).toContain('Unknown step: not-a-real-step');
    expect(stderr).toContain('register');
    expect(stderr).toContain('verify');
  });

  it('does not expose the obsolete remote WhatsApp groups setup step', () => {
    const { status, stderr } = runIndex(['--step', 'groups']);
    expect(status).toBe(1);
    expect(stderr).toContain('Unknown step: groups');
  });
});
