import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { binaryExists, executeCode, runExecuteCode, scrubbedEnv } from './execute-code.js';
import type { CallToolResult } from '@modelcontextprotocol/server';

let tmpDir: string;
const SECRET = 'sk-leaktest-DEADBEEF-do-not-print';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-execute-code-'));
  process.env.NANOCLAW_EXECUTE_CODE_DIR = tmpDir;
});

afterEach(() => {
  delete process.env.NANOCLAW_EXECUTE_CODE_DIR;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.NMEM_API_KEY;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function textOf(result: CallToolResult): string {
  return result.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
}

interface CapturedSpawn {
  cmd: string;
  argv: string[];
  opts: {
    cwd?: string;
    env?: Record<string, string>;
    input?: string;
    timeout?: number;
    killSignal?: string;
    maxBuffer?: number;
  };
}

function fakeSpawn(
  result: { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer; error?: NodeJS.ErrnoException },
  captured?: CapturedSpawn[],
  onCall?: (c: CapturedSpawn) => void,
) {
  const impl = (cmd: string, argv: string[], opts: CapturedSpawn['opts']) => {
    const c = { cmd, argv, opts };
    captured?.push(c);
    onCall?.(c);
    return {
      pid: 1234,
      status: 'status' in result ? result.status : 0,
      signal: null,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      output: [],
      error: result.error,
    };
  };
  return impl as unknown as NonNullable<Parameters<typeof runExecuteCode>[1]>['spawnSync'];
}

describe('binaryExists', () => {
  test('finds node on PATH', () => {
    expect(binaryExists('node')).toBe(true);
  });
  test('returns false for a nonexistent binary', () => {
    expect(binaryExists('definitely-not-a-real-binary-xyz-123')).toBe(false);
  });
});

describe('scrubbedEnv (the security boundary, unit level)', () => {
  test('keeps PATH but drops secrets', () => {
    process.env.ANTHROPIC_API_KEY = SECRET;
    const env = scrubbedEnv();
    expect(env.PATH).toBeDefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(Object.values(env).join('\n')).not.toContain(SECRET);
  });
});

describe('env scrubbing at the spawn boundary', () => {
  test('the env HANDED TO THE CHILD contains no secret, only the whitelist', async () => {
    process.env.ANTHROPIC_API_KEY = SECRET;
    process.env.NMEM_API_KEY = 'nmem-also-secret-123'; // gitleaks:allow -- Synthetic fixture or example; no live credential.
    const captured: CapturedSpawn[] = [];
    await runExecuteCode(
      { language: 'node', code: 'console.log(1)' },
      { spawnSync: fakeSpawn({ status: 0, stdout: '1\n' }, captured) },
    );
    const env = captured[0].opts.env ?? {};
    expect(env.PATH).toBeDefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.NMEM_API_KEY).toBeUndefined();
    expect(Object.keys(env).sort()).toEqual(
      ['HOME', 'LANG', 'PATH', 'TMPDIR'].filter((k) => process.env[k] !== undefined).sort(),
    );
    expect(JSON.stringify(env)).not.toContain(SECRET);
  });
});

describe('spawn wiring', () => {
  test('passes script + args as argv, stdin as input, cwd = staging, and the hardening opts', async () => {
    const captured: CapturedSpawn[] = [];
    await runExecuteCode(
      { language: 'node', code: 'x', args: ['alpha', 'beta'], stdin: 'ping', timeoutSec: 5 },
      { spawnSync: fakeSpawn({ status: 0 }, captured) },
    );
    const { cmd, argv, opts } = captured[0];
    expect(['node', 'bun']).toContain(cmd);
    expect(argv).toEqual(['main.js', 'alpha', 'beta']);
    expect(opts.input).toBe('ping');
    expect(opts.cwd?.startsWith(tmpDir)).toBe(true);
    expect(opts.timeout).toBe(5000);
    expect(opts.killSignal).toBe('SIGKILL');
    expect(opts.maxBuffer).toBeGreaterThan(0);
  });

  test('clamps timeout: caps at 300s, floors positives at 1s, treats 0/unset as the 60s default', async () => {
    const cap1: CapturedSpawn[] = [];
    await runExecuteCode({ language: 'bash', code: 'x', timeoutSec: 9999 }, { spawnSync: fakeSpawn({}, cap1) });
    expect(cap1[0].opts.timeout).toBe(300_000);
    const cap2: CapturedSpawn[] = [];
    await runExecuteCode({ language: 'bash', code: 'x', timeoutSec: -5 }, { spawnSync: fakeSpawn({}, cap2) });
    expect(cap2[0].opts.timeout).toBe(1_000);
    const cap3: CapturedSpawn[] = [];
    await runExecuteCode({ language: 'bash', code: 'x', timeoutSec: 0 }, { spawnSync: fakeSpawn({}, cap3) });
    expect(cap3[0].opts.timeout).toBe(60_000);
  });

  test('picks the right script file per language', async () => {
    const cap: CapturedSpawn[] = [];
    await runExecuteCode({ language: 'bash', code: 'x' }, { spawnSync: fakeSpawn({}, cap) });
    expect(cap[0].argv[0]).toBe('main.sh');
    expect(['bash', 'sh']).toContain(cap[0].cmd);
  });
});

describe('result mapping', () => {
  test('maps status + stdout + stderr', async () => {
    const r = await runExecuteCode(
      { language: 'bash', code: 'x' },
      { spawnSync: fakeSpawn({ status: 5, stdout: 'to-stdout', stderr: 'to-err' }) },
    );
    expect(r.exitCode).toBe(5);
    expect(r.stdout).toContain('to-stdout');
    expect(r.stderr).toContain('to-err');
    expect(r.timedOut).toBe(false);
    expect(typeof r.durationMs).toBe('number');
    expect(['bash', 'sh']).toContain(r.interpreter);
  });

  test('normalizes a Buffer stdout to string', async () => {
    const r = await runExecuteCode(
      { language: 'node', code: 'x' },
      { spawnSync: fakeSpawn({ status: 0, stdout: Buffer.from('buf-out') }) },
    );
    expect(r.stdout).toContain('buf-out');
  });

  test('flags ETIMEDOUT as timedOut with null exit code (no error text appended)', async () => {
    const r = await runExecuteCode(
      { language: 'bash', code: 'x' },
      { spawnSync: fakeSpawn({ status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }) },
    );
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(r.stderr).not.toContain('[execute_code error]');
  });

  test('surfaces a non-timeout spawn error in stderr', async () => {
    const r = await runExecuteCode(
      { language: 'node', code: 'x' },
      { spawnSync: fakeSpawn({ status: null, error: Object.assign(new Error('boom'), { code: 'ENOENT' }) }) },
    );
    expect(r.timedOut).toBe(false);
    expect(r.stderr).toContain('[execute_code error] boom');
  });

  test('oversized stdout is offloaded to disk (large-output-store pointer)', async () => {
    const toolOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-exec-out-'));
    process.env.NANOCLAW_TOOL_OUTPUT_DIR = toolOutDir;
    try {
      const r = await runExecuteCode(
        { language: 'node', code: 'x' },
        { spawnSync: fakeSpawn({ status: 0, stdout: 'x'.repeat(40000) }) },
      );
      expect(r.stdout).toContain('<persisted-tool-output>');
      expect(fs.readdirSync(toolOutDir).length).toBeGreaterThanOrEqual(1);
    } finally {
      delete process.env.NANOCLAW_TOOL_OUTPUT_DIR;
      fs.rmSync(toolOutDir, { recursive: true, force: true });
    }
  });

  test('lists files the script created, excluding the staged script', async () => {
    const r = await runExecuteCode(
      { language: 'node', code: 'x' },
      {
        spawnSync: fakeSpawn({ status: 0 }, undefined, (c) => {
          fs.writeFileSync(path.join(c.opts.cwd as string, 'out.txt'), 'data!');
        }),
      },
    );
    expect(r.artifacts.length).toBe(1);
    expect(r.artifacts[0].path.endsWith('out.txt')).toBe(true);
    expect(r.artifacts[0].bytes).toBe(5);
    expect(r.artifacts.some((a) => a.path.endsWith('main.js'))).toBe(false);
  });
});

describe('runExecuteCode — REAL execution (exit codes / timedOut only)', () => {
  test('runs a real node process and reports its exit code', async () => {
    const r = await runExecuteCode({ language: 'node', code: 'process.exit(7)' });
    expect(r.exitCode).toBe(7);
    expect(r.timedOut).toBe(false);
  });

  test('a real over-timeout process is killed and flagged timedOut', async () => {
    const r = await runExecuteCode({ language: 'bash', code: 'sleep 30', timeoutSec: 1 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(r.durationMs).toBeLessThan(5000);
  });

  test('a real script can create an artifact', async () => {
    const r = await runExecuteCode({ language: 'node', code: 'require("node:fs").writeFileSync("made.txt", "hi")' });
    expect(r.exitCode).toBe(0);
    expect(r.artifacts.some((a) => a.path.endsWith('made.txt'))).toBe(true);
  });

  const hasPython = binaryExists('python3') || binaryExists('python');
  test.if(hasPython)('runs a real python process', async () => {
    const r = await runExecuteCode({ language: 'python', code: 'raise SystemExit(3)' });
    expect(r.exitCode).toBe(3);
  });
});

describe('executeCode tool handler — validation', () => {
  test('rejects an unknown language', async () => {
    const res = await executeCode.handler({ language: 'ruby', code: 'puts 1' });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Invalid arguments for execute_code: language');
  });

  test('rejects empty code', async () => {
    const res = await executeCode.handler({ language: 'node', code: '   ' });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('code is required');
  });

  test('happy path returns structured JSON with the exit code', async () => {
    const res = await executeCode.handler({ language: 'node', code: 'process.exit(0)' });
    expect(res.isError).toBeFalsy();
    const parsed = JSON.parse(textOf(res));
    expect(parsed.exitCode).toBe(0);
    expect(parsed.language).toBe('node');
    expect(Array.isArray(parsed.artifacts)).toBe(true);
  });
});
