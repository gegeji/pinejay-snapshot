import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readSessionRecord, sessionRecordEvidence, sessionsDirBeside } from './usage-history-evidence.js';

const SDK_A = '0a0a0a0a-0000-4000-8000-00000000000a';
const SDK_B = '0b0b0b0b-0000-4000-8000-00000000000b';
const OPUS = 'claude-opus-4-8';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-evidence-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function assistant(at: string) {
  return { type: 'assistant', timestamp: at, message: { id: `msg-${at}`, role: 'assistant', content: [] } };
}

function costState(sessionId: string, cost: number, cacheRead: number) {
  return {
    type: 'cost-state',
    sessionId,
    totalCostUSD: cost,
    totalAPIDuration: 1,
    totalAPIDurationWithoutRetries: 1,
    totalToolDuration: 0,
    totalLinesAdded: 0,
    totalLinesRemoved: 0,
    totalDuration: 1,
    startTime: 1,
    modelUsage: {
      [OPUS]: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: cacheRead,
        cacheCreationInputTokens: 100,
        webSearchRequests: 0,
        costUSD: cost,
      },
    },
  };
}

function writeRecord(group: string, sessionId: string, lines: unknown[], name = `${sessionId}.jsonl`) {
  const dir = path.join(root, group, '.claude-shared', 'projects', '-workspace-agent');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));
}

function panelSession(group: string, session: string, claims: string[]) {
  const dir = path.join(root, group, session);
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'outbound.db'));
  db.exec('CREATE TABLE session_state (key TEXT PRIMARY KEY, value TEXT)');
  claims.forEach((id, i) =>
    db
      .prepare('INSERT INTO session_state (key, value) VALUES (?, ?)')
      .run(i === 0 ? 'continuation:claude' : `transcript-history:claude:${id}`, i === 0 ? id : '1'),
  );
  db.close();
}

const row = (createdAt: string, session = 'sess-1', group = 'demo_group') => ({
  agentGroupId: group,
  sessionId: session,
  createdAt,
});

describe('sessionRecordEvidence', () => {
  it('takes the last cost-state written before the row turn, or none before the first one', () => {
    panelSession('demo_group', 'sess-1', [SDK_A]);
    writeRecord('demo_group', SDK_A, [
      assistant('2026-10-10T01:00:05.000Z'),
      costState(SDK_A, 0.4, 1000),
      assistant('2026-10-10T02:00:05.000Z'),
      costState(SDK_A, 0.45, 2000),
      costState(SDK_B, 9, 9),
      { ...costState(SDK_A, -1, 1), totalCostUSD: -1 },
      '\u0000{"type":"cost-state", torn',
      assistant('2026-10-10T03:00:05.000Z'),
    ]);
    const evidence = sessionRecordEvidence(root);
    expect(evidence(row('2026-10-10T01:00:09.000Z'))).toMatchObject({ kind: 'none' });
    const second = evidence(row('2026-10-10T02:00:09.000Z'));
    expect(second).toMatchObject({ kind: 'cost-state', baselinePosition: 1 });
    expect(second.kind === 'cost-state' && second.snapshot?.total.costUsd).toBe(0.4);
    const third = evidence(row('2026-10-10T03:00:09.000Z'));
    expect(third).toMatchObject({ kind: 'cost-state', baselinePosition: 3 });
    expect(third.kind === 'cost-state' && third.snapshot?.models[OPUS].cacheRead).toBe(2000);
  });

  it('reads a record without cost-state (Claude Code 2.1.270 and earlier) as totals from zero', () => {
    panelSession('demo_group', 'sess-1', [SDK_A]);
    writeRecord('demo_group', SDK_A, [assistant('2026-10-10T01:00:05.000Z'), assistant('2026-10-10T02:00:05.000Z')]);
    expect(sessionRecordEvidence(root)(row('2026-10-10T02:00:09.000Z'))).toMatchObject({ kind: 'none' });
  });

  it('uses only the records the panel session claimed when the group has several sessions', () => {
    panelSession('demo_group', 'sess-1', [SDK_A]);
    panelSession('demo_group', 'sess-2', []);
    writeRecord('demo_group', SDK_A, [assistant('2026-10-10T01:00:05.000Z')]);
    writeRecord('demo_group', SDK_B, [costState(SDK_B, 1, 1), assistant('2026-10-10T01:00:08.000Z')]);
    const evidence = sessionRecordEvidence(root);
    expect(evidence(row('2026-10-10T01:00:09.000Z'))).toMatchObject({ kind: 'none' });
    expect(evidence(row('2026-10-10T01:00:09.000Z', 'sess-2'))).toEqual({ kind: 'unknown', reason: 'no-record' });
  });

  it('counts unclaimed agent records for the only session of a group, including rotated files', () => {
    panelSession('demo_group', 'sess-1', []);
    writeRecord(
      'demo_group',
      SDK_A,
      [assistant('2026-10-10T01:00:05.000Z'), costState(SDK_A, 0.4, 1000), assistant('2026-10-10T02:00:05.000Z')],
      `${SDK_A}.jsonl.rotated-1790000000000`,
    );
    expect(sessionRecordEvidence(root)(row('2026-10-10T02:00:09.000Z'))).toMatchObject({ kind: 'cost-state' });
  });

  it('has no evidence when the turn entry is missing or too far before the row', () => {
    panelSession('demo_group', 'sess-1', [SDK_A]);
    writeRecord('demo_group', SDK_A, [assistant('2026-10-10T01:00:05.000Z')]);
    const evidence = sessionRecordEvidence(root);
    expect(evidence(row('2026-10-10T00:59:00.000Z'))).toEqual({ kind: 'unknown', reason: 'no-turn-entry' });
    expect(evidence(row('2026-10-10T02:00:00.000Z'))).toEqual({ kind: 'unknown', reason: 'no-turn-entry' });
    expect(evidence(row('2026-10-10T01:00:09.000Z', 'sess-1', 'other_group'))).toEqual({
      kind: 'unknown',
      reason: 'no-record',
    });
  });

  it('reads records line by line across chunk boundaries and skips oversized lines', () => {
    panelSession('demo_group', 'sess-1', [SDK_A]);
    const filler = {
      type: 'user',
      timestamp: '2026-10-10T00:00:00.000Z',
      message: { content: 'x'.repeat(3 * 1024 * 1024) },
    };
    writeRecord('demo_group', SDK_A, [
      filler,
      assistant('2026-10-10T01:00:05.000Z'),
      filler,
      costState(SDK_A, 0.4, 1000),
      filler,
      assistant('2026-10-10T02:00:05.000Z'),
    ]);
    const file = path.join(root, 'demo_group', '.claude-shared', 'projects', '-workspace-agent', `${SDK_A}.jsonl`);
    const parsed = readSessionRecord(file, SDK_A);
    expect(parsed.readable).toBe(true);
    expect(parsed.turns.map((t) => t[1])).toEqual([1, 5]);
    expect(parsed.costStates.map((c) => c.position)).toEqual([3]);
    expect(sessionRecordEvidence(root)(row('2026-10-10T02:00:09.000Z'))).toMatchObject({
      kind: 'cost-state',
      baselinePosition: 3,
    });
  });

  it('reports an unreadable record instead of treating it as no evidence', () => {
    panelSession('demo_group', 'sess-1', [SDK_A]);
    writeRecord('demo_group', SDK_A, [assistant('2026-10-10T01:00:05.000Z')]);
    const file = path.join(root, 'demo_group', '.claude-shared', 'projects', '-workspace-agent', `${SDK_A}.jsonl`);
    fs.chmodSync(file, 0o000);
    try {
      expect(readSessionRecord(file, SDK_A).readable).toBe(false);
      const evidence = sessionRecordEvidence(root);
      expect(evidence(row('2026-10-10T01:00:09.000Z'))).toEqual({ kind: 'unknown', reason: 'unreadable' });
      expect(evidence.unreadable?.()).toEqual([file]);
    } finally {
      fs.chmodSync(file, 0o600);
    }
  });

  it('finds the sessions directory beside a central database file', () => {
    fs.mkdirSync(path.join(root, 'v2-sessions'));
    expect(sessionsDirBeside(path.join(root, 'v2.db'))).toBe(path.join(root, 'v2-sessions'));
    expect(sessionsDirBeside(':memory:')).toBeNull();
    expect(sessionsDirBeside(path.join(root, 'elsewhere', 'v2.db'))).toBeNull();
  });
});
