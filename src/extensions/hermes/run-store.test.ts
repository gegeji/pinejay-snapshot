import fs, { mkdtempSync, rmSync } from 'fs';
import path from 'path';
import { tmpdir } from 'os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { appendHermesFeedback, createHermesRun } from './run-store.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'hermes-run-store-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('Hermes run-store', () => {
  it('creates an empty timestamped run dir for the report, without the evidence bundle', () => {
    const run = createHermesRun({ groupDir: root, now: new Date('2026-05-09T10:00:00.000Z') });

    expect(path.basename(run.runDir)).toBe('20260509-100000');
    expect(run.runId).toBe('20260509-100000');
    expect(fs.readdirSync(run.runDir)).toEqual([]);
  });

  it('rejects duplicate run ids without touching the existing directory', () => {
    const now = new Date('2026-05-09T10:00:00.000Z');
    const first = createHermesRun({ groupDir: root, now });
    fs.writeFileSync(path.join(first.runDir, 'REPORT.md'), 'first');

    expect(() => createHermesRun({ groupDir: root, now })).toThrow();
    expect(fs.readFileSync(path.join(first.runDir, 'REPORT.md'), 'utf8')).toBe('first');
  });

  it('appends feedback as newline-delimited JSON', () => {
    appendHermesFeedback(root, {
      ts: '2026-05-09T11:00:00.000Z',
      operation_id: null,
      source_agent_group_id: 'soul_agent',
      kind: 'positive',
      observation_id: 'obs-1',
      text: '准',
    });

    const line = fs.readFileSync(path.join(root, 'feedback-log.md'), 'utf8').trim();
    expect(JSON.parse(line)).toMatchObject({ kind: 'positive', observation_id: 'obs-1' });
  });
});
