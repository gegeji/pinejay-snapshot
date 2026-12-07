import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/db/agent-groups.js', () => ({ getAgentGroup: (id: string) => ({ id, name: id }) }));

import type { Segment } from '../wiki/backfill.js';
import { migration141CreateWordbankBackfillState } from './migrations/141-wordbank-backfill.js';
import {
  BackfillRefused,
  createWordbankBackfill,
  wordbankBackfillPrompt,
  type BackfillRow,
  type WordbankBackfill,
} from './wordbank-backfill.js';
import { PHRASE_SELECTION_RULES } from './wordbank-instructions.js';

const ENABLED_AT = new Date('2026-11-22T12:00:00.000Z');

function segment(key: string, endedAt: string, group = 'qa_book_x'): Segment {
  const [sessionId, epoch] = key.split(':');
  return {
    key,
    agentGroupId: group,
    sessionId: sessionId!,
    epoch: Number(epoch),
    from: 0,
    to: 4,
    userTurns: 2,
    firstMessageId: `${sessionId}-m1`,
    discussedAt: endedAt,
    endedAt,
  };
}

let db: Database.Database;
let on: boolean;
let segments: Segment[];
let tasks: Map<string, string>;
let started: { id: string; session: unknown; suppressResultText?: boolean }[];
let stopped: string[];
let backfill: WordbankBackfill;

function row(key: string) {
  return db.prepare('SELECT * FROM wordbank_backfill_segments WHERE segment_key = ?').get(key) as Record<string, any>;
}

beforeEach(() => {
  db = new Database(':memory:');
  migration141CreateWordbankBackfillState.up(db);
  on = true;
  segments = [segment('s1:0', '2026-10-01T10:00:00.000Z'), segment('s2:1', '2026-11-01T10:00:00.000Z')];
  tasks = new Map();
  started = [];
  stopped = [];
  backfill = createWordbankBackfill({
    db: () => db,
    settings: () => ({ on, nightly: 10 }),
    inScope: (group) => group.startsWith('qa_book_'),
    timezone: () => 'UTC',
    agent: {
      runTask: (_group, request) => {
        started.push({ id: request.id!, session: request.session, suppressResultText: request.suppressResultText });
        tasks.set(request.id!, 'pending');
        return { sessionId: `run-${request.id}`, taskId: request.id!, created: true };
      },
      stopTask: (_group, _session, taskId) => {
        stopped.push(taskId);
      },
    },
    query: {
      listTasks: (_group: string, _session: string, options: unknown) => {
        const id = (options as { seriesOrId: string }).seriesOrId;
        const status = tasks.get(id);
        return status ? [{ id, seriesId: null, status, recurrence: null, content: '{}' }] : [];
      },
    } as never,
    segments: () => segments,
  });
});

function runningTask(key: string): { taskId: string; identity: { agentGroupId: string; sessionId: string } } {
  const r = row(key);
  return { taskId: r.task_id, identity: { agentGroupId: r.run_agent_group_id, sessionId: r.run_session_id } };
}

describe('the cutoff', () => {
  it('is fixed when the switch is first found on, and later discussions are left out', () => {
    backfill.tick(ENABLED_AT);
    expect(backfill.status(10).cutoff).toBe(ENABLED_AT.toISOString());

    segments.push(segment('s3:0', '2026-11-25T10:00:00.000Z'));
    const later = new Date('2026-12-20T12:00:00.000Z');
    expect(backfill.queue(50, {}, later).map((queued) => queued.segment)).toEqual(['s1:0', 's2:1']);
    expect(backfill.status(10).cutoff).toBe(ENABLED_AT.toISOString());
  });

  it('is not written while the switch is off', () => {
    on = false;
    backfill.tick(ENABLED_AT);
    expect(backfill.status(10).cutoff).toBeNull();
    expect(() => backfill.queue(1, {}, ENABLED_AT)).toThrow(/off/);
  });
});

describe('running segments', () => {
  it('starts one silent isolated Soul run at a time and never runs a done segment again', () => {
    backfill.tick(ENABLED_AT);
    backfill.queue(2, {}, ENABLED_AT);
    backfill.tick(ENABLED_AT);
    backfill.tick(ENABLED_AT);
    expect(started).toHaveLength(1);
    expect(started[0]!.session).toMatchObject({ kind: 'isolated-run' });
    expect(started[0]!.suppressResultText).toBe(true);

    tasks.set(started[0]!.id, 'completed');
    backfill.tick(ENABLED_AT);
    expect(started).toHaveLength(2);
    tasks.set(started[1]!.id, 'completed');
    backfill.tick(ENABLED_AT);
    expect(backfill.status(10).counts).toEqual({ done: 2 });
    expect(backfill.queue(50, {}, ENABLED_AT)).toEqual([]);
  });

  it('marks a task past its deadline failed, stops it, and retries a failed segment once', () => {
    segments = [segment('s1:0', '2026-10-01T10:00:00.000Z')];
    backfill.tick(ENABLED_AT);
    backfill.queue(1, {}, ENABLED_AT);
    backfill.tick(ENABLED_AT);
    const late = new Date(ENABLED_AT.getTime() + 3 * 3_600_000);
    backfill.tick(late);
    expect(row('s1:0')).toMatchObject({ status: 'failed', error: 'deadline', attempts: 1 });
    expect(stopped).toEqual([started[0]!.id]);

    expect(backfill.queue(1, {}, late)).toHaveLength(1);
    backfill.tick(late);
    tasks.set(started[1]!.id, 'failed');
    backfill.tick(late);
    expect(row('s1:0')).toMatchObject({ status: 'failed', attempts: 2 });
    expect(backfill.queue(1, {}, late)).toEqual([]);
  });

  it('runs up to the nightly limit between 01:00 and 06:00 only', () => {
    backfill.tick(ENABLED_AT);
    backfill.tick(new Date('2026-11-23T12:00:00.000Z'));
    expect(started).toHaveLength(0);
    backfill.tick(new Date('2026-11-23T02:00:00.000Z'));
    expect(started).toHaveLength(1);
    expect(row(segments.find((s) => row(s.key))!.key).trigger).toBe('nightly');
  });
});

describe('the backfill basis', () => {
  beforeEach(() => {
    backfill.tick(ENABLED_AT);
    backfill.queue(1, {}, ENABLED_AT);
    backfill.tick(ENABLED_AT);
  });

  it('names the segment for the run the Host started', () => {
    const { taskId, identity } = runningTask('s1:0');
    expect(backfill.servesRun(identity)).toBe(true);
    expect(backfill.basis(identity, { taskId }, ENABLED_AT)).toMatchObject({
      segmentKey: 's1:0',
      agentGroupId: 'qa_book_x',
      sessionId: 's1',
      epoch: 0,
    });
  });

  it('refuses an unknown task, another session of the same group and another group in the run session', () => {
    const { taskId, identity } = runningTask('s1:0');
    expect(() => backfill.basis(identity, { taskId: 'wordbank-backfill-copied' }, ENABLED_AT)).toThrow(BackfillRefused);
    const soulChat = { agentGroupId: identity.agentGroupId, sessionId: 'sess-soul-chat' };
    expect(() => backfill.basis(soulChat, { taskId }, ENABLED_AT)).toThrow(BackfillRefused);
    expect(backfill.servesRun(soulChat)).toBe(false);
    const otherGroup = { agentGroupId: 'qa_book_x', sessionId: identity.sessionId };
    expect(() => backfill.basis(otherGroup, { taskId }, ENABLED_AT)).toThrow(BackfillRefused);
    expect(backfill.servesRun(otherGroup)).toBe(false);
  });

  it('refuses a finished task and one past its deadline', () => {
    const { taskId, identity } = runningTask('s1:0');
    expect(() => backfill.basis(identity, { taskId }, new Date(ENABLED_AT.getTime() + 3 * 3_600_000))).toThrow(
      BackfillRefused,
    );
    tasks.set(taskId, 'completed');
    backfill.tick(ENABLED_AT);
    expect(() => backfill.basis(identity, { taskId }, ENABLED_AT)).toThrow(BackfillRefused);
    expect(backfill.servesRun(identity)).toBe(false);
  });

  it('refuses the next write once switched off, and settles the task as stopped', () => {
    const { taskId, identity } = runningTask('s1:0');
    on = false;
    expect(() => backfill.basis(identity, { taskId }, ENABLED_AT)).toThrow(/switched off/);
    expect(backfill.servesRun(identity)).toBe(false);
    tasks.set(taskId, 'completed');
    backfill.tick(ENABLED_AT);
    expect(row('s1:0')).toMatchObject({ status: 'stopped', error: 'switched-off' });
    backfill.tick(ENABLED_AT);
    expect(started).toHaveLength(1);
  });

  it('settles a task that ends after the switch went off as stopped, even when it never called again', () => {
    const { taskId } = runningTask('s1:0');
    on = false;
    tasks.set(taskId, 'completed');
    backfill.tick(ENABLED_AT);
    expect(row('s1:0')).toMatchObject({ status: 'stopped', error: 'switched-off' });
    on = true;
    expect(backfill.queue(1, {}, ENABLED_AT)).toEqual([{ segment: 's1:0', topic: 'qa_book_x' }]);
  });

  it('marks the running run switched off when its call is refused at the door', () => {
    const { identity } = runningTask('s1:0');
    expect(backfill.stopRunIfSwitchedOff(identity)).toBe(false);
    on = false;
    expect(backfill.stopRunIfSwitchedOff({ agentGroupId: 'soul_agent', sessionId: 'soul-chat' })).toBe(false);
    expect(backfill.stopRunIfSwitchedOff(identity)).toBe(true);
    expect(row('s1:0')).toMatchObject({ status: 'running', error: 'switched-off' });
  });

  it('gives the segment range and the cutoff with the basis', () => {
    const { taskId, identity } = runningTask('s1:0');
    expect(backfill.basis(identity, { taskId }, ENABLED_AT)).toMatchObject({
      turnFrom: 0,
      turnTo: 4,
      until: ENABLED_AT.toISOString(),
    });
  });

  it('settles a run whose check could not run as failed, retries it once, then leaves it failed', () => {
    let { taskId, identity } = runningTask('s1:0');
    backfill.markCheckUnavailable(backfill.basis(identity, { taskId }, ENABLED_AT), 'quote check: timed out');
    tasks.set(taskId, 'completed');
    backfill.tick(ENABLED_AT);
    expect(row('s1:0')).toMatchObject({
      status: 'failed',
      attempts: 1,
      error: 'check-unavailable: quote check: timed out',
    });

    backfill.queue(1, {}, ENABLED_AT);
    backfill.tick(ENABLED_AT);
    ({ taskId, identity } = runningTask('s1:0'));
    expect(row('s1:0')).toMatchObject({ status: 'running', attempts: 2, error: null });
    backfill.markCheckUnavailable(
      backfill.basis(identity, { taskId }, ENABLED_AT),
      'discussion check: malformed answer',
    );
    tasks.set(taskId, 'completed');
    backfill.tick(ENABLED_AT);
    expect(row('s1:0')).toMatchObject({ status: 'failed', attempts: 2 });
    expect(backfill.queue(50, {}, ENABLED_AT).map((queued) => queued.segment)).toEqual(['s2:1']);
    expect(row('s1:0')).toMatchObject({ status: 'failed', attempts: 2 });
  });

  it('keeps a switch-off mark over a check mark: the segment is stopped', () => {
    const { taskId, identity } = runningTask('s1:0');
    const scope = backfill.basis(identity, { taskId }, ENABLED_AT);
    on = false;
    backfill.stopRunIfSwitchedOff(identity);
    backfill.markCheckUnavailable(scope, 'quote check: offline');
    tasks.set(taskId, 'completed');
    backfill.tick(ENABLED_AT);
    expect(row('s1:0')).toMatchObject({ status: 'stopped', error: 'switched-off' });
  });

  it('records what the task kept and its closing note', () => {
    const { taskId, identity } = runningTask('s1:0');
    const scope = backfill.basis(identity, { taskId }, ENABLED_AT);
    backfill.noteSaved(scope, 3);
    backfill.finish(scope, 'kept 3 phrases');
    expect(row('s1:0')).toMatchObject({ entries_saved: 3, note: 'kept 3 phrases' });
  });
});

describe('the backfill task prompt', () => {
  it('carries the phrase standard and asks for the turn that talks about each phrase', () => {
    backfill.tick(ENABLED_AT);
    backfill.queue(1, {}, ENABLED_AT);
    const prompt = wordbankBackfillPrompt(row('s1:0') as BackfillRow, 'wordbank-backfill-x');
    expect(prompt).toContain(PHRASE_SELECTION_RULES);
    expect(prompt).toContain('that turn must really talk about this phrase');
  });
});
