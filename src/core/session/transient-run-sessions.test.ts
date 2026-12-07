import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/nanoclaw-transient-run-sessions-test';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});
vi.mock('../../shared/log.js', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { initTestDb, closeDb, runMigrations, createAgentGroup } = await import('../../shared/db/index.js');
const { getSession, updateSession } = await import('../../shared/db/sessions.js');
const { resolveAuditorRunSession, sessionDir, inboundDbPath, outboundDbPath, runtimeEventsPendingDir } =
  await import('./session-manager.js');
const { planTransientRunSessions, applyTransientRunSessionPlan } = await import('./transient-run-sessions.js');
const Database = (await import('better-sqlite3')).default;

const NOW = new Date('2026-09-17T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const notRunning = () => false;
const archived: string[] = [];
const archive = (session: { id: string }) => {
  archived.push(session.id);
};

function iso(msAgo: number): string {
  return new Date(NOW.getTime() - msAgo).toISOString();
}

function makeRun(
  group: string,
  runKey: string,
  opts: { status?: string; finishedAgo?: number; undelivered?: boolean } = {},
): string {
  const { session } = resolveAuditorRunSession(group, runKey);
  const finishedAt = iso(opts.finishedAgo ?? 8 * DAY);
  const inbound = new Database(inboundDbPath(group, session.id));
  inbound
    .prepare(`INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, 1, 'task', ?, ?, '{}')`)
    .run(`task-${runKey}`, finishedAt, opts.status ?? 'completed');
  const outbound = new Database(outboundDbPath(group, session.id));
  outbound
    .prepare(`INSERT INTO processing_ack (message_id, status, status_changed) VALUES (?, 'completed', ?)`)
    .run(`task-${runKey}`, finishedAt);
  outbound
    .prepare(`INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, 1, ?, 'chat', '{}')`)
    .run(`out-${runKey}`, finishedAt);
  if (!opts.undelivered)
    inbound
      .prepare(`INSERT INTO delivered (message_out_id, delivered_at) VALUES (?, ?)`)
      .run(`out-${runKey}`, finishedAt);
  inbound.close();
  outbound.close();
  return session.id;
}

function plan() {
  return planTransientRunSessions({ now: NOW, isContainerRunning: notRunning });
}

function actionOf(sessionId: string) {
  return plan().find((item) => item.sessionId === sessionId);
}

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  runMigrations(initTestDb());
  for (const id of ['chronicle_auditor', 'chronicle_adjudicator', 'feed_intel']) {
    createAgentGroup({ id, name: id, folder: id, created_at: iso(30 * DAY) });
  }
});

beforeEach(() => {
  archived.length = 0;
});

afterEach(() => {
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('transient run session selection', () => {
  it('deletes runs finished beyond retention and closes recently finished ones', () => {
    const old = makeRun('chronicle_auditor', 'relation-old', { finishedAgo: 8 * DAY });
    const recent = makeRun('chronicle_adjudicator', 'adjudicate-recent', { finishedAgo: 2 * HOUR });
    const fresh = makeRun('chronicle_auditor', 'relation-fresh', { finishedAgo: 10 * 60 * 1000 });

    expect(actionOf(old)?.action).toBe('delete');
    expect(actionOf(recent)?.action).toBe('close');
    expect(actionOf(fresh)).toMatchObject({ action: 'keep', reason: 'within retention' });

    const result = applyTransientRunSessionPlan(plan(), {
      now: NOW,
      isContainerRunning: notRunning,
      archiveBeforeDelete: archive,
    });
    expect(result.deleted).toEqual([old]);
    expect(result.closed.sort()).toEqual([old, recent].sort());
    expect(fs.existsSync(sessionDir('chronicle_auditor', old))).toBe(false);
    expect(getSession(old)?.status).toBe('closed');
    expect(fs.existsSync(sessionDir('chronicle_adjudicator', recent))).toBe(true);
    expect(getSession(fresh)?.status).toBe('active');
  });

  it('keeps unfinished, undelivered and running sessions however old', () => {
    const pending = makeRun('chronicle_auditor', 'relation-pending', { status: 'pending' });
    const paused = makeRun('chronicle_auditor', 'relation-paused', { status: 'paused' });
    const undelivered = makeRun('chronicle_auditor', 'relation-undelivered', { undelivered: true });
    const running = makeRun('chronicle_auditor', 'relation-running');
    const withEvents = makeRun('chronicle_auditor', 'relation-events');
    fs.mkdirSync(runtimeEventsPendingDir('chronicle_auditor', withEvents), { recursive: true });
    fs.writeFileSync(path.join(runtimeEventsPendingDir('chronicle_auditor', withEvents), 'e.json'), '{}');

    const items = planTransientRunSessions({ now: NOW, isContainerRunning: (id) => id === running });
    const byId = new Map(items.map((item) => [item.sessionId, item]));
    expect(byId.get(pending)).toMatchObject({ action: 'keep', reason: 'task not finished' });
    expect(byId.get(paused)).toMatchObject({ action: 'keep', reason: 'task not finished' });
    expect(byId.get(undelivered)).toMatchObject({ action: 'keep', reason: 'outbound not delivered' });
    expect(byId.get(running)).toMatchObject({ action: 'keep', reason: 'container running' });
    expect(byId.get(withEvents)).toMatchObject({ action: 'keep', reason: 'pending host files' });
  });

  it('never selects other groups or the flow state directories', () => {
    const other = resolveAuditorRunSession('feed_intel', 'relation-x').session.id;
    const stateDir = path.join(TEST_DIR, 'v2-sessions', 'chronicle_auditor', '_auditor');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'chronicle-auditor-state.json'), '{}');
    makeRun('chronicle_auditor', 'relation-old');

    const items = plan();
    expect(items.some((item) => item.sessionId === other)).toBe(false);
    applyTransientRunSessionPlan(items, { now: NOW, isContainerRunning: notRunning, archiveBeforeDelete: archive });
    expect(fs.existsSync(path.join(stateDir, 'chronicle-auditor-state.json'))).toBe(true);
  });
});

describe('applying a plan', () => {
  it('refuses an item that became unfinished after planning', () => {
    const id = makeRun('chronicle_auditor', 'relation-old');
    const items = plan();
    const inbound = new Database(inboundDbPath('chronicle_auditor', id));
    inbound
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES ('late', 2, 'task', ?, 'pending', '{}')`,
      )
      .run(iso(0));
    inbound.close();

    const result = applyTransientRunSessionPlan(items, {
      now: NOW,
      isContainerRunning: notRunning,
      archiveBeforeDelete: archive,
    });
    expect(result.deleted).toEqual([]);
    expect(result.refused[0]).toMatchObject({ sessionId: id });
    expect(getSession(id)?.status).toBe('active');
    expect(fs.existsSync(sessionDir('chronicle_auditor', id))).toBe(true);
  });

  it('archives the conversation before deleting, and keeps the directory when archiving fails', () => {
    const ok = makeRun('chronicle_auditor', 'relation-ok');
    const bad = makeRun('chronicle_auditor', 'relation-bad');
    const order: string[] = [];
    const result = applyTransientRunSessionPlan(plan(), {
      now: NOW,
      isContainerRunning: notRunning,
      archiveBeforeDelete: (session) => {
        order.push(`${session.id}:${fs.existsSync(sessionDir('chronicle_auditor', session.id))}`);
        if (session.id === bad) throw new Error('disk full');
      },
    });
    expect(order.sort()).toEqual([`${bad}:true`, `${ok}:true`].sort());
    expect(result.deleted).toEqual([ok]);
    expect(result.archived).toEqual([ok]);
    expect(result.archiveFailed).toEqual([{ sessionId: bad, reason: 'archive failed: disk full' }]);
    expect(fs.existsSync(sessionDir('chronicle_auditor', bad))).toBe(true);
  });

  it('refuses to delete a session directory that is a symlink', () => {
    const id = makeRun('chronicle_auditor', 'relation-old');
    const dir = sessionDir('chronicle_auditor', id);
    const moved = path.join(TEST_DIR, 'elsewhere');
    fs.renameSync(dir, moved);
    fs.symlinkSync(moved, dir);

    const result = applyTransientRunSessionPlan(plan(), {
      now: NOW,
      isContainerRunning: notRunning,
      archiveBeforeDelete: archive,
    });
    expect(result.deleted).toEqual([]);
    expect(result.refused).toContainEqual({ sessionId: id, reason: 'directory failed containment check' });
    expect(fs.existsSync(moved)).toBe(true);
  });

  it("removes the deleted session's kept images and nothing else in the store", () => {
    const id = makeRun('chronicle_auditor', 'relation-old');
    const other = makeRun('chronicle_auditor', 'relation-fresh', { finishedAgo: 10 * 60 * 1000 });
    const store = path.join(TEST_DIR, 'v2-sessions', 'chronicle_auditor', '.sent-images');
    for (const sid of [id, other]) {
      fs.mkdirSync(path.join(store, sid, 'msg-1'), { recursive: true });
      fs.writeFileSync(path.join(store, sid, 'msg-1', 'a.png'), 'x');
    }
    applyTransientRunSessionPlan(plan(), { now: NOW, isContainerRunning: notRunning, archiveBeforeDelete: archive });
    expect(fs.existsSync(sessionDir('chronicle_auditor', id))).toBe(false);
    expect(fs.existsSync(path.join(store, id))).toBe(false);
    expect(fs.existsSync(path.join(store, other, 'msg-1', 'a.png'))).toBe(true);
  });

  it('keeps the kept images when the session directory is not deleted', () => {
    const id = makeRun('chronicle_auditor', 'relation-bad');
    const store = path.join(TEST_DIR, 'v2-sessions', 'chronicle_auditor', '.sent-images', id);
    fs.mkdirSync(store, { recursive: true });
    applyTransientRunSessionPlan(plan(), {
      now: NOW,
      isContainerRunning: notRunning,
      archiveBeforeDelete: () => {
        throw new Error('disk full');
      },
    });
    expect(fs.existsSync(store)).toBe(true);
  });

  it("does not follow a link standing in for the session's kept images", () => {
    const id = makeRun('chronicle_auditor', 'relation-old');
    const base = path.join(TEST_DIR, 'v2-sessions', 'chronicle_auditor', '.sent-images');
    const outside = path.join(TEST_DIR, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
    fs.mkdirSync(base, { recursive: true });
    fs.symlinkSync(outside, path.join(base, id));
    applyTransientRunSessionPlan(plan(), { now: NOW, isContainerRunning: notRunning, archiveBeforeDelete: archive });
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('x');
    expect(fs.lstatSync(path.join(base, id)).isSymbolicLink()).toBe(true);
  });

  it('does not follow a link standing in for the .sent-images directory', () => {
    const id = makeRun('chronicle_auditor', 'relation-old');
    const outside = path.join(TEST_DIR, 'outside');
    fs.mkdirSync(path.join(outside, id), { recursive: true });
    fs.writeFileSync(path.join(outside, id, 'keep.txt'), 'x');
    fs.symlinkSync(outside, path.join(TEST_DIR, 'v2-sessions', 'chronicle_auditor', '.sent-images'));
    applyTransientRunSessionPlan(plan(), { now: NOW, isContainerRunning: notRunning, archiveBeforeDelete: archive });
    expect(fs.readFileSync(path.join(outside, id, 'keep.txt'), 'utf8')).toBe('x');
  });

  it('defers deletions beyond maxDeletes to a later pass', () => {
    makeRun('chronicle_auditor', 'relation-a');
    makeRun('chronicle_auditor', 'relation-b');
    makeRun('chronicle_auditor', 'relation-c');

    const first = applyTransientRunSessionPlan(plan(), {
      now: NOW,
      isContainerRunning: notRunning,
      maxDeletes: 2,
      archiveBeforeDelete: archive,
    });
    expect(first.deleted).toHaveLength(2);
    expect(first.deferred).toBe(1);
    const second = applyTransientRunSessionPlan(plan(), {
      now: NOW,
      isContainerRunning: notRunning,
      maxDeletes: 2,
      archiveBeforeDelete: archive,
    });
    expect(second.deleted).toHaveLength(1);
    expect(second.deferred).toBe(0);
  });
});

describe('resolveAuditorRunSession after closing', () => {
  it('reopens a closed run while its directory exists, and starts a new run after deletion', () => {
    const first = resolveAuditorRunSession('chronicle_auditor', 'manual-req-1').session.id;
    updateSession(first, { status: 'closed' });

    const reused = resolveAuditorRunSession('chronicle_auditor', 'manual-req-1');
    expect(reused).toMatchObject({ created: false, session: { id: first, status: 'active' } });

    updateSession(first, { status: 'closed' });
    fs.rmSync(sessionDir('chronicle_auditor', first), { recursive: true });
    const fresh = resolveAuditorRunSession('chronicle_auditor', 'manual-req-1');
    expect(fresh.created).toBe(true);
    expect(fresh.session.id).not.toBe(first);
  });
});
