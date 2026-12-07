import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSessionDigestJob } from './extension.js';
import { writeSessionDigest } from './session-digest.js';

let dir: string;
const cli = vi.fn(async () => JSON.stringify({ threads: [] }));

function job() {
  return createSessionDigestJob({ dir, timezone: 'Asia/Shanghai', cli: () => cli });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-job-'));
  cli.mockClear();
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('hermes session digest job', () => {
  it('waits until 09:00 Host time, then collects once', async () => {
    const early = new Date('2026-10-19T00:30:00.000Z');
    const due = new Date('2026-10-19T01:05:00.000Z');
    const j = job();

    expect(j.run({ now: early })).toBeUndefined();
    await j.run({ now: due });
    expect(cli).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(dir, 'session-digest.json'))).toBe(true);

    expect(j.run({ now: new Date(due.getTime() + 3600_000) })).toBeUndefined();
  });

  it('never collects in a rehearsal', () => {
    expect(job().run({ now: new Date('2026-10-19T03:00:00.000Z'), rehearsal: true })).toBeUndefined();
    expect(cli).not.toHaveBeenCalled();
  });

  it('collects when the cached digest is from yesterday', async () => {
    writeSessionDigest(dir, {
      generatedAt: '2026-10-18T01:05:00.000Z',
      windowStart: '2026-10-11T01:05:00.000Z',
      threads: [],
      omittedThreads: 0,
      errors: [],
    });
    await job().run({ now: new Date('2026-10-19T01:30:00.000Z') });
    expect(cli).toHaveBeenCalledTimes(1);
  });
});
