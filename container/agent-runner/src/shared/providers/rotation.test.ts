import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { ClaudeProvider } from './claude.js';
import { resolveRotationReason } from './rotation.js';

let tmp: string;

const ENV_KEYS = [
  'HOME',
  'CLAUDE_CONFIG_DIR',
  'NANOCLAW_CONVERSATIONS_DIR',
  'CLAUDE_TRANSCRIPT_ROTATE_BYTES',
  'CLAUDE_TRANSCRIPT_ROTATE_AGE_DAYS',
] as const;

let saved: Record<string, string | undefined>;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-'));
  saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.HOME = tmp;
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.NANOCLAW_CONVERSATIONS_DIR = path.join(tmp, 'conversations');
  delete process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES;
  delete process.env.CLAUDE_TRANSCRIPT_ROTATE_AGE_DAYS;
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeSizedFile(name: string, bytes: number): string {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, 'x'.repeat(bytes));
  return p;
}

const MS_PER_DAY = 86_400_000;

describe('resolveRotationReason (shared pure decision)', () => {
  it('returns a MB reason when the file exceeds the byte cap', () => {
    const p = writeSizedFile('big.jsonl', 200 * 1024);
    const reason = resolveRotationReason({
      path: p,
      startMs: Date.now(),
      maxBytes: 64 * 1024,
      maxAgeMs: 14 * MS_PER_DAY,
    });
    expect(reason).toContain('MB');
    expect(reason).toContain('cap');
  });

  it('returns null for a small, recent file', () => {
    const p = writeSizedFile('small.jsonl', 4096);
    expect(
      resolveRotationReason({ path: p, startMs: Date.now(), maxBytes: 1024 * 1024, maxAgeMs: 14 * MS_PER_DAY }),
    ).toBeNull();
  });

  it('returns null when the file is missing (stat fails)', () => {
    expect(
      resolveRotationReason({
        path: path.join(tmp, 'does-not-exist.jsonl'),
        startMs: Date.now(),
        maxBytes: 1,
        maxAgeMs: 1,
      }),
    ).toBeNull();
  });

  it('returns a day reason for a small-but-old file under a finite age cap', () => {
    const p = writeSizedFile('old.jsonl', 2048);
    const reason = resolveRotationReason({
      path: p,
      startMs: Date.now() - 10 * MS_PER_DAY,
      maxBytes: 1024 * 1024,
      maxAgeMs: 7 * MS_PER_DAY,
    });
    expect(reason).toContain('d old');
  });

  it('size cap wins over the age cap when both trip', () => {
    const p = writeSizedFile('big-old.jsonl', 200 * 1024);
    const reason = resolveRotationReason({
      path: p,
      startMs: Date.now() - 30 * MS_PER_DAY,
      maxBytes: 64 * 1024,
      maxAgeMs: 7 * MS_PER_DAY,
    });
    expect(reason).toContain('MB');
    expect(reason).not.toContain('old');
  });

  describe('(b) a non-finite age cap disables the age check', () => {
    const oldStartMs = () => Date.now() - 365 * MS_PER_DAY;

    it('Infinity age cap → null even for a very old small file', () => {
      const p = writeSizedFile('ancient.jsonl', 2048);
      expect(
        resolveRotationReason({ path: p, startMs: oldStartMs(), maxBytes: 1024 * 1024, maxAgeMs: Infinity }),
      ).toBeNull();
    });

    it('NaN (absent/unparseable) age cap → null even for a very old small file', () => {
      const p = writeSizedFile('ancient2.jsonl', 2048);
      expect(
        resolveRotationReason({ path: p, startMs: oldStartMs(), maxBytes: 1024 * 1024, maxAgeMs: Number.NaN }),
      ).toBeNull();
    });

    it('a finite age cap still trips for the same old file (sanity contrast)', () => {
      const p = writeSizedFile('ancient3.jsonl', 2048);
      expect(
        resolveRotationReason({ path: p, startMs: oldStartMs(), maxBytes: 1024 * 1024, maxAgeMs: 14 * MS_PER_DAY }),
      ).toContain('d old');
    });

    it('a null startMs disables the age check regardless of cap', () => {
      const p = writeSizedFile('nostart.jsonl', 2048);
      expect(resolveRotationReason({ path: p, startMs: null, maxBytes: 1024 * 1024, maxAgeMs: 1 })).toBeNull();
    });
  });
});

function writeClaudeTranscript(sessionId: string, bytes: number): string {
  const dir = path.join(tmp, '.claude', 'projects', '-workspace-agent');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${sessionId}.jsonl`);
  const first =
    JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'hi' } }) +
    '\n';
  fs.writeFileSync(p, first + 'x'.repeat(Math.max(0, bytes - first.length)));
  return p;
}

describe('(a) the provider reads its own rotate env vars', () => {
  it('ClaudeProvider honors CLAUDE_TRANSCRIPT_ROTATE_BYTES', () => {
    process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES = String(64 * 1024);
    writeClaudeTranscript('sess-own', 200 * 1024);
    expect(new ClaudeProvider().maybeRotateContinuation('sess-own')).toContain('MB');

    delete process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES;
    writeClaudeTranscript('sess-default', 200 * 1024);
    expect(new ClaudeProvider().maybeRotateContinuation('sess-default')).toBeNull();
  });
});
