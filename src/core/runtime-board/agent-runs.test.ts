import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgentRunsGroupNotFoundError, queryAgentRuns } from './agent-runs.js';
import { InvalidQueryError } from './http-errors.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import type { AgentRunsResponse, SoulJudgement } from '../../shared/contracts/shared/agent-runs-wire.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { closeDb, getDb } from '../../shared/db/connection.js';
import { recordRuntimeEvent, type RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { ensureSchema } from '../../shared/db/session-db.js';
import { createSession } from '../../shared/db/sessions.js';
import { createAgentCredentialVerifier, issueAgentCredential } from '../../shared/runtime-board/agent-credentials.js';

const NOW = Date.parse('2026-03-20T12:00:00.000Z');
const MIN = 60_000;
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * MIN).toISOString();

let root: string;
const inboundPathFor = (_group: string, sessionId: string) => path.join(root, sessionId, 'inbound.db');
const outboundPathFor = (_group: string, sessionId: string) => path.join(root, sessionId, 'outbound.db');

function query(groupId: string, search = ''): AgentRunsResponse {
  return queryAgentRuns(groupId, new URLSearchParams(search), {
    now: NOW,
    timezone: 'UTC',
    inboundPathFor,
    outboundPathFor,
  });
}

function group(id: string, name: string): void {
  createAgentGroup({ id, name, folder: `groups/${id}`, created_at: at(60 * 24 * 40) });
}

function session(id: string, groupId: string, threadId: string | null, status: 'active' | 'closed' = 'active'): void {
  createSession({
    id,
    agent_group_id: groupId,
    messaging_group_id: null,
    thread_id: threadId,
    status,
    container_status: 'idle',
    last_active: null,
    created_at: at(60 * 24 * 35),
  });
}

function event(input: Omit<RecordRuntimeEventInput, 'severity' | 'summary'>): void {
  recordRuntimeEvent({ severity: 'info', summary: 'test', ...input });
}

function outcome(groupId: string, sessionId: string, taskId: string, minutesAgo: number, extra: object = {}): void {
  event({
    agentGroupId: groupId,
    sessionId,
    taskId,
    occurredAt: at(minutesAgo),
    detail: {
      kind: 'task.outcome',
      seriesId: null,
      artifacts: [],
      empty: false,
      durationMs: 60_000,
      outcomeStatus: 'completed',
      ...extra,
    },
  });
}

function usage(
  groupId: string,
  sessionId: string,
  turnId: string | null,
  minutesAgo: number,
  cost: number,
  estimated = 0,
) {
  getDb()
    .prepare(
      `INSERT INTO usage_turns (usage_uuid, created_at, agent_group_id, session_id, turn_id, cost_usd, cost_estimated)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(`u-${Math.random()}`, at(minutesAgo), groupId, sessionId, turnId, cost, estimated);
}

interface TaskFixture {
  id: string;
  status: string;
  minutesAgo: number;
  processAfter?: string | null;
  recurrence?: string | null;
  seriesId?: string | null;
  turnId?: string | null;
  title?: string;
  kind?: string;
}

function inbound(sessionId: string, tasks: TaskFixture[]): void {
  fs.mkdirSync(path.join(root, sessionId), { recursive: true });
  const dbPath = inboundPathFor('', sessionId);
  ensureSchema(dbPath, 'inbound');
  const db = new Database(dbPath);
  const insert = db.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, recurrence, series_id, turn_id, tries, trigger, content)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)`,
  );
  for (const task of tasks) {
    insert.run(
      task.id,
      task.kind ?? 'task',
      at(task.minutesAgo),
      task.status,
      task.processAfter ?? null,
      task.recurrence ?? null,
      task.seriesId ?? null,
      task.turnId ?? null,
      JSON.stringify({ prompt: 'do it', ...(task.title ? { task_meta: { title: task.title } } : {}) }),
    );
  }
  db.close();
}

function outbound(sessionId: string, processing: Array<{ id: string; since: string }>, tool: string | null): void {
  fs.mkdirSync(path.join(root, sessionId), { recursive: true });
  const dbPath = outboundPathFor('', sessionId);
  ensureSchema(dbPath, 'outbound');
  const db = new Database(dbPath);
  for (const row of processing) {
    db.prepare(`INSERT INTO processing_ack (message_id, status, status_changed) VALUES (?, 'processing', ?)`).run(
      row.id,
      row.since,
    );
  }
  if (tool) {
    db.prepare(`INSERT INTO container_state (id, current_tool, tool_started_at, updated_at) VALUES (1, ?, ?, ?)`).run(
      tool,
      at(1),
      at(1),
    );
  }
  db.close();
}

beforeEach(() => {
  initMigratedTestDb();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runs-'));
});

afterEach(() => {
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('task runs', () => {
  beforeEach(() => {
    group('ag-tasks', 'Tasks agent');
    session('sess-backend', 'ag-tasks', null);
    session('sess-chat', 'ag-tasks', 'telegram:-100:7');
  });

  it('builds a scheduled run from its outcome, with turns and cost from its turn, and the next scheduled task', () => {
    inbound('sess-backend', [
      {
        id: 't1',
        status: 'completed',
        minutesAgo: 120,
        recurrence: '0 8 * * *',
        seriesId: 's-digest',
        turnId: 'turn-1',
        title: 'Morning digest',
      },
      {
        id: 't9',
        status: 'pending',
        minutesAgo: 10,
        processAfter: at(-600),
        recurrence: '0 8 * * *',
        seriesId: 's-digest',
        title: 'Morning digest',
      },
    ]);
    outcome('ag-tasks', 'sess-backend', 't1', 100, { seriesId: 's-digest' });
    usage('ag-tasks', 'sess-backend', 'turn-1', 101, 0.01);
    usage('ag-tasks', 'sess-backend', 'turn-1', 100.5, 0.02, 1);
    usage('ag-tasks', 'sess-backend', 'turn-other', 50, 5);

    const result = query('ag-tasks');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      id: 'sess-backend/t1',
      taskId: 't1',
      seriesId: 's-digest',
      startedAt: at(101),
      endedAt: at(100),
      source: { kind: 'scheduled', title: 'Morning digest', fromSessionId: null },
      status: 'succeeded',
      turns: 2,
      durationMs: 60_000,
      costEstimated: true,
      soul: null,
    });
    expect(result.rows[0]!.costUsd).toBeCloseTo(0.03);
    expect(result.nextScheduled).toEqual({ title: 'Morning digest', at: at(-600) });
    expect(result.sources).toEqual([{ key: 's-digest', label: 'Morning digest', count: 1 }]);
    expect(result.soulQuota).toBeNull();
  });

  it('marks a task failed after its retries with the recorded reason and filters by segment', () => {
    outcome('ag-tasks', 'sess-backend', 't1', 300);
    event({
      agentGroupId: 'ag-tasks',
      sessionId: 'sess-backend',
      occurredAt: at(200),
      detail: { kind: 'schedule.task-failed-after-max-retries', messageId: 't2', reason: 'turn-crashed', tries: 5 },
    });

    const all = query('ag-tasks');
    expect(all.counts).toEqual({ all: 2, failed: 1, running: 0 });
    const failed = query('ag-tasks', 'segment=failed');
    expect(failed.rows.map((row) => row.id)).toEqual(['sess-backend/t2']);
    expect(failed.rows[0]).toMatchObject({ status: 'failed', failureReason: 'turn-crashed', endedAt: at(200) });
    expect(() => query('ag-tasks', 'segment=sent')).toThrow(InvalidQueryError);
  });

  it('lists a processing task as running with the tool it is in', () => {
    inbound('sess-backend', [{ id: 't3', status: 'processing', minutesAgo: 5, title: 'Weekly report' }]);
    outbound('sess-backend', [{ id: 't3', since: at(4) }], 'Bash');

    const result = query('ag-tasks', 'segment=running');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      id: 'sess-backend/t3',
      status: 'running',
      startedAt: at(4),
      endedAt: null,
      currentStep: 'Bash',
      durationMs: null,
      source: { kind: 'one-off', title: 'Weekly report' },
    });
    expect(result.counts.running).toBe(1);
  });

  it('names the conversation a task was set from', () => {
    outcome('ag-tasks', 'sess-chat', 't4', 30);
    const [row] = query('ag-tasks').rows;
    expect(row!.source).toMatchObject({
      kind: 'from-conversation',
      fromSessionId: 'sess-chat',
      fromSessionName: 'Tasks agent',
    });
  });

  it('pages newest first with an opaque cursor and counts what is left', () => {
    for (let i = 1; i <= 5; i++) outcome('ag-tasks', 'sess-backend', `p${i}`, 100 - i * 10);
    const first = query('ag-tasks', 'limit=2');
    expect(first.rows.map((row) => row.taskId)).toEqual(['p5', 'p4']);
    expect(first.remaining).toBe(3);
    const second = query('ag-tasks', `limit=2&before=${first.nextBefore}`);
    expect(second.rows.map((row) => row.taskId)).toEqual(['p3', 'p2']);
    expect(second.remaining).toBe(1);
    const last = query('ag-tasks', `limit=2&before=${second.nextBefore}`);
    expect(last.rows.map((row) => row.taskId)).toEqual(['p1']);
    expect(last.nextBefore).toBeNull();
    expect(last.counts.all).toBe(5);
    expect(() => query('ag-tasks', 'before=not-a-cursor')).toThrow(InvalidQueryError);
    expect(() => query('ag-tasks', 'limit=0')).toThrow(InvalidQueryError);
  });

  it('ignores runs older than the window', () => {
    outcome('ag-tasks', 'sess-backend', 'old', 60 * 24 * 31);
    expect(query('ag-tasks').rows).toEqual([]);
  });

  it('answers not found for an unknown group', () => {
    expect(() => query('ag-missing')).toThrow(AgentRunsGroupNotFoundError);
  });
});

describe('isolated runs whose session directory is gone', () => {
  beforeEach(() => {
    group('ag-auditor', 'Auditor');
    session('sess-iso-task', 'ag-auditor', 'auditor:relation-audit:42', 'closed');
    session('sess-iso-msg', 'ag-auditor', 'auditor:adjudicate:7', 'closed');
  });

  it('keeps a task run from central records and sums the whole session', () => {
    outcome('ag-auditor', 'sess-iso-task', 'task-42', 60);
    usage('ag-auditor', 'sess-iso-task', 'turn-a', 61, 0.1);
    usage('ag-auditor', 'sess-iso-task', 'turn-b', 60.5, 0.2);

    const [row] = query('ag-auditor').rows;
    expect(row).toMatchObject({
      id: 'sess-iso-task/task-42',
      source: { kind: 'one-off', title: 'relation-audit:42' },
      status: 'succeeded',
      turns: 2,
    });
    expect(row!.costUsd).toBeCloseTo(0.3);
    expect(query('ag-auditor').readErrors).toEqual([]);
  });

  it('lists a session that took turns without a task as one background run', () => {
    usage('ag-auditor', 'sess-iso-msg', 'turn-1', 90, 0.5);
    usage('ag-auditor', 'sess-iso-msg', 'turn-2', 80, 0.25);
    usage('ag-auditor', 'sess-iso-msg', 'turn-3', 70, 0.25);

    const result = query('ag-auditor');
    expect(result.rows).toEqual([
      {
        id: 'sess-iso-msg',
        sessionId: 'sess-iso-msg',
        taskId: null,
        seriesId: null,
        startedAt: at(90),
        endedAt: at(70),
        source: { kind: 'background', title: 'adjudicate:7', fromSessionId: null, fromSessionName: null },
        status: 'succeeded',
        failureReason: null,
        currentStep: null,
        turns: 3,
        durationMs: 20 * MIN,
        costUsd: 1,
        costEstimated: false,
        soul: null,
      },
    ]);
    expect(result.sources).toEqual([{ key: 'background', label: null, count: 1 }]);
  });

  it('gives a backend session no duration: its first and last turn can be weeks apart', () => {
    session('sess-backend', 'ag-auditor', null);
    usage('ag-auditor', 'sess-backend', 'turn-a', 60 * 24 * 10, 0.5);
    usage('ag-auditor', 'sess-backend', 'turn-b', 10, 0.5);

    const [row] = query('ag-auditor').rows;
    expect(row).toMatchObject({ id: 'sess-backend', source: { kind: 'background' }, turns: 2, durationMs: null });
  });
});

describe('Soul wakes', () => {
  const judgement: SoulJudgement = {
    decision: 'sent',
    reason: 'sent',
    note: 'A reply is due today.',
    basis: [{ kind: 'email', id: 'm1', label: 'Invoice' }],
    read: { email: 2, 'nmem-thread': 1 },
    calls: [{ tool: 'thread_search', calls: 1, failed: 0 }],
  };

  beforeEach(() => {
    group('soul_agent', 'Soul');
    session('sess-w1', 'soul_agent', 'auditor:soul-wake:w1', 'closed');
    session('sess-w2', 'soul_agent', 'auditor:soul-mail-check:w2', 'closed');
    session('sess-w3', 'soul_agent', 'auditor:soul-wake:w3', 'closed');
    const sources = [
      { source: 'mail', count: 2, origins: {} },
      { source: 'nmem-threads', count: 1, origins: { codex: 1 } },
    ] as const;
    event({
      agentGroupId: 'soul_agent',
      sessionId: 'sess-w1',
      taskId: 'w1',
      occurredAt: at(31),
      detail: { kind: 'soul.judgement', judgement },
    });
    event({
      agentGroupId: 'soul_agent',
      sessionId: 'sess-w1',
      taskId: 'w1',
      occurredAt: at(30),
      detail: { kind: 'soul.wake', sources: [...sources], decision: 'sent', judgement: null, sent: 1 },
    });
    event({
      agentGroupId: 'soul_agent',
      sessionId: 'sess-w2',
      taskId: 'w2',
      occurredAt: at(200),
      detail: { kind: 'soul.mail-wake', emails: 3, sent: 0 },
    });
    event({
      agentGroupId: 'soul_agent',
      sessionId: 'sess-w3',
      taskId: 'w3',
      occurredAt: at(60 * 13),
      detail: {
        kind: 'soul.wake-failed',
        wake: 'w3',
        sources: [{ source: 'lasting-issue', count: 1, origins: {} }],
        sent: 2,
        reason: 'stalled',
        error: 'unsettled for twelve hours',
      },
    });
  });

  it('carries wake sources and the judgement, with Soul segments and today’s quota', () => {
    const result = query('soul_agent');
    expect(result.counts).toEqual({ all: 3, sent: 1, 'not-sent': 1, failed: 1, running: 0 });
    expect(result.soulQuota).toEqual({ sentToday: 1, limit: 5 });
    expect(result.sources.find((entry) => entry.key === 'mail')).toEqual({ key: 'mail', label: null, count: 2 });

    const sent = query('soul_agent', 'segment=sent').rows;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ id: 'sess-w1/w1', status: 'succeeded', source: { kind: 'soul-wake' } });
    expect(sent[0]!.soul).toEqual({
      sources: [
        { source: 'mail', count: 2, origins: {} },
        { source: 'nmem-threads', count: 1, origins: { codex: 1 } },
      ],
      decision: 'sent',
      judgement,
      sent: 1,
      failureReason: null,
    });

    const mail = query('soul_agent', 'segment=not-sent').rows[0]!;
    expect(mail.soul).toMatchObject({ decision: 'not-sent', sources: [{ source: 'mail', count: 3 }], judgement: null });

    const failed = query('soul_agent', 'segment=failed').rows[0]!;
    expect(failed).toMatchObject({ status: 'failed', failureReason: 'unsettled for twelve hours' });
    expect(failed.soul?.decision).toBe('failed');
  });

  it('filters by wake source', () => {
    expect(query('soul_agent', 'source=nmem-threads').rows.map((row) => row.taskId)).toEqual(['w1']);
    expect(query('soul_agent', 'source=mail').rows.map((row) => row.taskId)).toEqual(['w1', 'w2']);
    expect(() => query('soul_agent', 'source=s-digest')).toThrow(InvalidQueryError);
  });
});

describe('GET /api/runtime-board/agent-groups/:id/runs', () => {
  let server: RuntimeBoardServer | null = null;

  afterEach(async () => {
    await server?.close();
    server = null;
  });

  function get(port: number, pathname: string, secret: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: pathname,
          headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${secret}` },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  it('answers a read-only agent credential and is listed in the API index', async () => {
    group('ag-tasks', 'Tasks agent');
    session('sess-backend', 'ag-tasks', null, 'closed');
    recordRuntimeEvent({
      severity: 'info',
      summary: 'test',
      agentGroupId: 'ag-tasks',
      sessionId: 'sess-backend',
      taskId: 't1',
      detail: {
        kind: 'task.outcome',
        seriesId: null,
        artifacts: [],
        empty: false,
        durationMs: 1000,
        outcomeStatus: 'completed',
      },
    });
    const credentials = path.join(root, 'agent-credentials.json');
    const { secret } = issueAgentCredential(credentials, { name: 'reader', scope: 'read', createdBy: 'test' });
    const webDistDir = path.join(root, 'web');
    fs.mkdirSync(webDistDir);
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body></body></html>');
    server = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir,
      loopbackToken: 'loopback',
      agentCredentials: { enabled: true, verify: createAgentCredentialVerifier(credentials), recordAudit: () => {} },
    });
    const port = Number(new URL(server.url).port);

    const found = await get(port, '/api/runtime-board/agent-groups/ag-tasks/runs', secret);
    expect(found.status).toBe(200);
    const body = JSON.parse(found.body) as AgentRunsResponse;
    expect(body.rows.map((row) => row.id)).toEqual(['sess-backend/t1']);

    expect((await get(port, '/api/runtime-board/agent-groups/ag-missing/runs', secret)).status).toBe(404);
    expect((await get(port, '/api/runtime-board/agent-groups/ag-tasks/runs?segment=x', secret)).status).toBe(400);

    const index = JSON.parse((await get(port, '/api/runtime-board/api-index', secret)).body);
    const entry = index.endpoints.find(
      (e: { path: string }) => e.path === '/api/runtime-board/agent-groups/:agentGroupId/runs',
    );
    expect(entry).toMatchObject({ method: 'GET', access: 'read', auth: { agentCredential: true } });
  });
});
