import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { builtInHostRegistrations } from '../../../core/extension-runtime/built-in-registrations.js';
import { installRegisteredEventKinds } from '../../../core/runtime-board/recovery-registry.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from '../../../core/runtime-board/server.js';
import { resetSnapshotCacheForTests } from '../../../core/runtime-board/snapshot-cache.js';
import { closeDb, getDb } from '../../../shared/db/connection.js';
import { apply as chronicleApply, configurePathsForTest, _resetForTest } from '../chronicle-writer.js';
import { getWritableDb } from '../db/connection.js';
import { applyInitSchema } from '../db/schema.js';
import {
  CHRONICLE_LOCK_RETRY_MAX_ATTEMPTS,
  dispatchChronicleCommandScoped,
  type WithChronicleInboundDb,
} from './chronicle-dispatcher.js';
import { initMigratedTestDb } from '../../../shared/db/__tests__/migrated-test-db.js';

installRegisteredEventKinds(builtInHostRegistrations.eventKinds);

const TOKEN = 'fixed-loopback-token';

interface IssueView {
  issueKey: string;
  occurrenceCount: number;
  occurrences: Array<{ kind: string; detail: Record<string, unknown> }>;
}

let testDir: string;
let chronicleDbPath: string;
let inDb: Database.Database;
let blocker: Database.Database | null = null;
let board: RuntimeBoardServer | null = null;

const withInboundDb: WithChronicleInboundDb = (fn) => Promise.resolve(fn(inDb));

function ctxAt(attempts: number) {
  return {
    agentGroupId: 'chronicle_agent',
    sessionId: 'sess-chronicle',
    attempts,
    scheduleRetry: async () => ({ attempts: attempts + 1, nextAttemptAt: '2026-11-19T03:00:00.000Z' }),
  };
}

function fragmentCommand(id: string, inboundId: string, sourceFlags: string) {
  return {
    id,
    kind: 'chronicle_command',
    content: JSON.stringify({
      op: 'add-fragment-if-new',
      argv: ['今天和小王去爬山', JSON.stringify([inboundId]), '2026-11-19', sourceFlags],
      actor: '对话官',
    }),
  };
}

async function invalidInput(id: string): Promise<void> {
  await dispatchChronicleCommandScoped(fragmentCommand(id, `in-${id}`, 'family'), ctxAt(0), withInboundDb);
}

async function lockedOut(id: string): Promise<void> {
  blocker = new Database(chronicleDbPath);
  blocker.exec('BEGIN');
  blocker.prepare('SELECT COUNT(*) FROM fragments').get();
  try {
    await dispatchChronicleCommandScoped(
      fragmentCommand(id, `in-${id}`, 'self'),
      ctxAt(CHRONICLE_LOCK_RETRY_MAX_ATTEMPTS - 1),
      withInboundDb,
    );
  } finally {
    blocker.exec('COMMIT');
    blocker.close();
    blocker = null;
  }
}

async function getJson<T>(pathAndQuery: string): Promise<{ status: number; body: T }> {
  const response = await fetch(`${board!.url}${pathAndQuery}`, {
    headers: { 'x-nanoclaw-loopback-token': TOKEN },
  });
  return { status: response.status, body: (await response.json()) as T };
}

async function applyFailedIssues(): Promise<IssueView[]> {
  const { body } = await getJson<{ issues: IssueView[] }>('/api/runtime-board/issues?states=firing&limit=500');
  return body.issues.filter((issue) => issue.occurrences[0]?.kind === 'chronicle.apply-failed');
}

beforeEach(async () => {
  initMigratedTestDb();
  resetSnapshotCacheForTests();
  testDir = mkdtempSync(path.join(tmpdir(), 'chronicle-apply-failed-issues-'));
  chronicleDbPath = path.join(testDir, 'chronicle.db');
  _resetForTest();
  const chronicleDb = new Database(chronicleDbPath);
  applyInitSchema(chronicleDb);
  chronicleDb.close();
  configurePathsForTest({ dbPath: chronicleDbPath });
  const warmUp = await chronicleApply({
    op: 'add-fragment-if-new',
    argv: ['warm-up', JSON.stringify(['in-warm-up']), '2026-11-19', 'self'],
    actor: 'host-test',
  });
  expect(warmUp).toMatchObject({ ok: true });
  getWritableDb().pragma('busy_timeout = 20');
  inDb = new Database(':memory:');
  inDb.exec(`
    CREATE TABLE delivered (
      message_out_id TEXT PRIMARY KEY, platform_message_id TEXT,
      status TEXT NOT NULL DEFAULT 'delivered', delivered_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_attempt_at TEXT, last_error TEXT
    );
  `);
  board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir: '/nonexistent',
    loopbackToken: TOKEN,
  });
});

afterEach(async () => {
  await board?.close();
  board = null;
  if (blocker) {
    blocker.exec('COMMIT');
    blocker.close();
    blocker = null;
  }
  inDb.close();
  _resetForTest();
  resetSnapshotCacheForTests();
  closeDb();
  rmSync(testDir, { recursive: true, force: true });
});

describe('Chronicle write failures on the problems page', () => {
  it('keeps each operation and error code its own problem', async () => {
    await invalidInput('out-a');
    await invalidInput('out-b');
    await lockedOut('out-c');
    await dispatchChronicleCommandScoped(
      { id: 'out-d', kind: 'chronicle_command', content: JSON.stringify({ op: 'rogue-op', argv: [], actor: 'x' }) },
      ctxAt(0),
      withInboundDb,
    );

    const recorded = getDb()
      .prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE kind = 'chronicle.apply-failed'")
      .get() as { n: number };
    expect(recorded.n).toBe(4);

    const issues = await applyFailedIssues();
    const byCause = new Map(
      issues.map((issue) => [`${issue.occurrences[0].detail.op}/${issue.occurrences[0].detail.code}`, issue]),
    );
    expect([...byCause.keys()].sort()).toEqual([
      'add-fragment-if-new/CHRONICLE_INTERNAL_ERROR',
      'add-fragment-if-new/CHRONICLE_INVALID_INPUT',
      'rogue-op/UNKNOWN_OP',
    ]);
    expect(byCause.get('add-fragment-if-new/CHRONICLE_INVALID_INPUT')?.occurrenceCount).toBe(2);
    expect(byCause.get('add-fragment-if-new/CHRONICLE_INTERNAL_ERROR')?.occurrenceCount).toBe(1);

    for (const issue of issues) {
      const { status, body } = await getJson<IssueView>(
        `/api/runtime-board/issues/${encodeURIComponent(issue.issueKey)}`,
      );
      expect(status).toBe(200);
      expect(body.issueKey).toBe(issue.issueKey);
      expect(new Set(body.occurrences.map((o) => `${o.detail.op}/${o.detail.code}`)).size).toBe(1);
    }
  });

  it('opens a link to the former single Chronicle write problem at the problem of the latest failure', async () => {
    const formerKey = `issue-v1-${createHash('sha256').update('chronicle.apply-failed').digest('hex').slice(0, 20)}`;
    expect((await getJson(`/api/runtime-board/issues/${formerKey}`)).status).toBe(404);

    await invalidInput('out-a');
    await lockedOut('out-c');

    const latest = (await applyFailedIssues()).find(
      (issue) => issue.occurrences[0].detail.code === 'CHRONICLE_INTERNAL_ERROR',
    );
    expect(latest).toBeDefined();
    const { status, body } = await getJson<IssueView>(`/api/runtime-board/issues/${formerKey}`);
    expect(status).toBe(200);
    expect(body.issueKey).toBe(latest!.issueKey);
  });

  it('still answers 404 for a key no kind ever produced', async () => {
    await invalidInput('out-a');
    expect((await getJson('/api/runtime-board/issues/issue-v1-00000000000000000000')).status).toBe(404);
  });
});
