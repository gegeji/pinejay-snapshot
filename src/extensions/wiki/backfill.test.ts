import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/db/agent-groups.js', () => ({
  getAgentGroup: (id: string) => ({ id, name: `Invented ${id}` }),
}));
vi.mock('../../shared/db/sessions.js', () => ({ getSession: () => undefined, getAllSessions: () => [] }));

import type { TaskRow } from '../../shared/contracts/host-capabilities.js';
import {
  backfillPrompt,
  conversationSegments,
  createBackfill,
  MAX_ATTEMPTS,
  parseGroupScope,
  type Backfill,
  type BackfillSettings,
  type LedgerRow,
  type Segment,
} from './backfill.js';
import * as conversations from './conversations.js';
import type { ConversationTurn } from './conversations.js';
import { openWikiDb } from './db.js';
import { addQuestion, createPage, writeSection, WikiInputError } from './store.js';

const NOON = new Date('2026-11-16T12:00:00.000Z');
const NIGHT = new Date('2026-11-16T18:00:00.000Z');
const TZ = 'Asia/Shanghai';

let db: Database.Database;
let settings: BackfillSettings;
let segments: Segment[];
let tasks: Map<string, TaskRow & { sessionId: string }>;
let stopped: string[];
let inserted: { agentGroupId: string; id: string; prompt: string; session: unknown }[];
let backfill: Backfill;

function segment(n: number, agentGroupId = 'qa_book_invented'): Segment {
  return {
    key: `sess-${n}:0`,
    agentGroupId,
    sessionId: `sess-${n}`,
    epoch: 0,
    from: 0,
    to: 4,
    userTurns: 2,
    firstMessageId: `in-${n}-1`,
    discussedAt: `2026-10-0${n}T09:00:00.000Z`,
    endedAt: `2026-10-0${n}T10:00:00.000Z`,
  };
}

function finishTask(taskId: string, status: 'completed' | 'failed'): void {
  const task = tasks.get(taskId)!;
  tasks.set(taskId, { ...task, status });
}

function row(key: string) {
  return db.prepare('SELECT * FROM backfill_segments WHERE segment_key = ?').get(key) as Record<string, any>;
}

function runIdentity(key: string) {
  const r = row(key);
  return { agentGroupId: r.run_agent_group_id as string, sessionId: r.run_session_id as string, taskId: r.task_id };
}

beforeEach(() => {
  db = openWikiDb(':memory:');
  settings = { on: true, inScope: parseGroupScope(undefined), nightly: 10, agentGroupId: 'soul_agent' };
  segments = [segment(3), segment(2), segment(1)];
  tasks = new Map();
  stopped = [];
  inserted = [];
  let runs = 0;
  backfill = createBackfill({
    db: () => db,
    settings: () => settings,
    isWikiGroup: (agentGroupId) => agentGroupId === 'soul_agent',
    timezone: () => TZ,
    segments: (inScope) => segments.filter((s) => inScope(s.agentGroupId)),
    agent: {
      runTask(agentGroupId, request) {
        runs += 1;
        const sessionId = `run-${runs}`;
        inserted.push({ agentGroupId, id: request.id, prompt: request.prompt, session: request.session });
        tasks.set(request.id, {
          id: request.id,
          seriesId: null,
          status: 'pending',
          recurrence: null,
          content: '{}',
          sessionId,
        } as TaskRow & { sessionId: string });
        return { sessionId, taskId: request.id, created: true };
      },
      stopTask(_group, _session, taskId) {
        stopped.push(taskId);
      },
    },
    query: {
      listTasks: (_group, sessionId, filter) =>
        [...tasks.values()].filter((t) => t.sessionId === sessionId && t.id === filter.seriesOrId),
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe('discussion segments', () => {
  const turn = (index: number, role: 'user' | 'assistant', epoch: number, at: string): ConversationTurn => ({
    dir: role === 'user' ? 'in' : 'out',
    seq: index,
    messageId: `m-${index}`,
    role,
    text: 'x',
    timestamp: at,
    epoch,
    senderUserId: null,
  });

  it('splits a conversation at its clears and waits until the newest one has been quiet', () => {
    const turns = [
      turn(0, 'user', 0, '2026-10-01T09:00:00.000Z'),
      turn(1, 'assistant', 0, '2026-10-01T09:01:00.000Z'),
      turn(2, 'user', 1, '2026-10-02T09:00:00.000Z'),
      turn(3, 'user', 2, '2026-11-15T09:00:00.000Z'),
      turn(4, 'assistant', 2, '2026-11-15T09:01:00.000Z'),
    ];
    const found = conversationSegments({ agentGroupId: 'g', sessionId: 's' }, turns, NOON);
    expect(found.map((s) => [s.key, s.from, s.to, s.firstMessageId])).toEqual([['s:0', 0, 2, 'm-0']]);
    const later = conversationSegments({ agentGroupId: 'g', sessionId: 's' }, turns, new Date('2026-11-20T00:00:00Z'));
    expect(later.map((s) => [s.key, s.from, s.to])).toEqual([
      ['s:0', 0, 2],
      ['s:2', 3, 5],
    ]);
  });

  it('takes reading groups by default and named groups, never an excluded one', () => {
    const scope = parseGroupScope('qa_book_*,qa_generic_invented_study,-qa_book_invented_test');
    expect(scope('qa_book_magazine')).toBe(true);
    expect(scope('qa_generic_invented_study')).toBe(true);
    expect(scope('qa_book_invented_test')).toBe(false);
    expect(scope('qa_generic_invented_trip')).toBe(false);
    expect(parseGroupScope(undefined)('qa_book_magazine')).toBe(true);
    expect(parseGroupScope(undefined)('soul_agent')).toBe(false);
    expect(parseGroupScope('*')('soul_agent')).toBe(false);
  });
});

describe('the backfill ledger', () => {
  it('runs queued segments one at a time in isolated runs and records the pages each wrote', () => {
    expect(backfill.queue(2, {}, NOON).map((q) => q.segment)).toEqual(['sess-3:0', 'sess-2:0']);
    backfill.tick(NOON);
    backfill.tick(NOON);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.session).toEqual({ kind: 'isolated-run', runKey: inserted[0]!.id });
    expect(inserted[0]!.prompt).toContain('session sess-3, turns 0 to 3');
    expect(inserted[0]!.prompt).toContain(`"taskId": "${inserted[0]!.id}"`);

    const id = runIdentity('sess-3:0');
    const basis = backfill.basis(id, { taskId: id.taskId }, NOON);
    const page = createPage(db, { title: '玻璃蛙', basis }, NOON);
    db.prepare(
      `INSERT INTO citations (id, page_id, number, kind, title, locator, quoted, created_by, created_at)
      VALUES ('cit_1', ?, 1, 'unsourced', '', '{}', 'x', 'soul_agent', ?)`,
    ).run(page.pageId, NOON.toISOString());
    writeSection(
      db,
      {
        pageId: page.pageId,
        baseVersion: 1,
        heading: null,
        paragraphs: [[{ text: '玻璃蛙是一种蛙。', citations: ['cit_1', 'cit_1'] }]],
        summary: '导语',
        basis,
      },
      NOON,
    );
    const block = db
      .prepare('SELECT content FROM blocks WHERE section_id IN (SELECT id FROM sections WHERE page_id = ?)')
      .get(page.pageId) as { content: string };
    expect(JSON.parse(block.content)).toEqual([{ t: '玻璃蛙是一种蛙。' }, { c: 'cit_1' }]);
    finishTask(id.taskId, 'completed');
    backfill.tick(NOON);

    const done = row('sess-3:0');
    expect(done.status).toBe('done');
    expect(JSON.parse(done.pages_created)).toEqual([{ pageId: page.pageId, title: '玻璃蛙' }]);
    expect(JSON.parse(done.pages_updated)).toEqual([]);
    const pageRow = db.prepare('SELECT origin, backfilled FROM pages WHERE id = ?').get(page.pageId);
    expect(pageRow).toEqual({ origin: 'backfill', backfilled: 1 });
    const causes = db.prepare('SELECT DISTINCT cause FROM changes WHERE page_id = ?').all(page.pageId);
    expect(causes).toEqual([{ cause: 'backfill' }]);
    expect(inserted).toHaveLength(2);
    expect(row('sess-2:0').status).toBe('running');
  });

  it('skips segments already processed when run again, and retries a failed one only once more', () => {
    backfill.queue(1, {}, NOON);
    backfill.tick(NOON);
    finishTask(runIdentity('sess-3:0').taskId, 'completed');
    backfill.tick(NOON);
    expect(backfill.queue(1, {}, NOON).map((q) => q.segment)).toEqual(['sess-2:0']);
    backfill.tick(NOON);
    finishTask(runIdentity('sess-2:0').taskId, 'failed');
    backfill.tick(NOON);
    expect(row('sess-2:0')).toMatchObject({ status: 'failed', error: 'task-failed', attempts: 1 });

    expect(backfill.queue(3, {}, NOON).map((q) => q.segment)).toEqual(['sess-2:0', 'sess-1:0']);
    backfill.tick(NOON);
    finishTask(runIdentity('sess-2:0').taskId, 'failed');
    backfill.tick(NOON);
    expect(row('sess-2:0').attempts).toBe(MAX_ATTEMPTS);
    expect(backfill.queue(3, {}, NOON).map((q) => q.segment)).toEqual([]);
    expect(row('sess-3:0').attempts).toBe(1);
  });

  it('refuses a backfill basis from any session but the running task’s own run', () => {
    backfill.queue(1, {}, NOON);
    backfill.tick(NOON);
    const id = runIdentity('sess-3:0');
    const refused = (identity: { agentGroupId: string; sessionId: string }, taskId: unknown) => {
      try {
        backfill.basis(identity, { taskId }, NOON);
        return null;
      } catch (err) {
        return (err as WikiInputError).code;
      }
    };
    expect(refused(id, id.taskId)).toBeNull();
    expect(refused({ agentGroupId: 'soul_agent', sessionId: 'sess-soul-chat' }, id.taskId)).toBe('basis-rejected');
    expect(refused({ agentGroupId: 'qa_book_invented', sessionId: id.sessionId }, id.taskId)).toBe('basis-rejected');
    expect(refused(id, 'wiki-backfill-forged')).toBe('basis-rejected');
    expect(refused(id, undefined)).toBe('basis-required');
    finishTask(id.taskId, 'completed');
    backfill.tick(NOON);
    expect(refused(id, id.taskId)).toBe('basis-rejected');
  });
});

describe('the supplement of a done segment', () => {
  function citation(id: string, pageId: string, kind: string, locator: Record<string, unknown>, number: number) {
    db.prepare(
      `INSERT INTO citations (id, page_id, number, kind, title, locator, quoted, created_by, created_at)
       VALUES (?, ?, ?, ?, 'x', ?, 'x', 'soul_agent', ?)`,
    ).run(id, pageId, number, kind, JSON.stringify(locator), NOON.toISOString());
  }

  function firstRun(): { pageId: string; questionId: string } {
    backfill.queue(1, {}, NOON);
    backfill.tick(NOON);
    const id = runIdentity('sess-3:0');
    const basis = backfill.basis(id, { taskId: id.taskId }, NOON);
    const page = createPage(db, { title: '玻璃蛙', basis }, NOON);
    citation('cit_article', page.pageId, 'library', { path: 'a.html', n: 1 }, 1);
    writeSection(
      db,
      {
        pageId: page.pageId,
        baseVersion: 1,
        heading: null,
        paragraphs: [[{ text: '玻璃蛙是一种蛙。', citations: ['cit_article'] }]],
        summary: '导语',
        basis,
      },
      NOON,
    );
    const { questionId } = addQuestion(
      db,
      {
        pageId: page.pageId,
        askedOn: '2026-10-03',
        question: '它怎么变透明？',
        answered: false,
        citations: ['cit_article'],
        basis,
      },
      NOON,
    );
    finishTask(id.taskId, 'completed');
    backfill.tick(NOON);
    expect(row('sess-3:0').status).toBe('done');
    return { pageId: page.pageId, questionId };
  }

  function supplementBasis() {
    const id = runIdentity('sess-3:0');
    return { id, basis: backfill.basis(id, { taskId: id.taskId }, NOON) };
  }

  const code = (fn: () => unknown) => {
    try {
      fn();
      return null;
    } catch (err) {
      return err instanceof WikiInputError ? err.code : (err as Error).message;
    }
  };

  it('queues only a done segment, runs it as a supplement and keeps the first run’s record', () => {
    const { pageId } = firstRun();
    const created = row('sess-3:0').pages_created;
    expect(backfill.done({})).toMatchObject([
      {
        segment: 'sess-3:0',
        run: 'backfill',
        pages: [{ pageId, title: '玻璃蛙' }],
        questions: 1,
        questionsWithTurns: 0,
      },
    ]);
    expect(backfill.done({ agentGroupId: 'qa_book_other' })).toEqual([]);
    expect(() => backfill.supplement('sess-9:0', NOON)).toThrow(/No backfilled segment/);

    const replayStatus = db.prepare("UPDATE backfill_segments SET chronicle_status = ? WHERE segment_key = 'sess-3:0'");
    replayStatus.run('running');
    expect(() => backfill.supplement('sess-3:0', NOON)).toThrow(/Chronicle/);
    replayStatus.run('done');

    expect(backfill.supplement('sess-3:0', NOON)).toMatchObject({ segment: 'sess-3:0', questions: 1 });
    backfill.tick(NOON);
    expect(inserted).toHaveLength(2);
    const prompt = inserted[1]!.prompt;
    expect(prompt).toContain('[Wiki backfill supplement]');
    expect(prompt).toContain(`"玻璃蛙" (${pageId})`);
    expect(prompt).toContain('wiki_cite_question');
    expect(prompt).toContain('Do not create pages, write or rewrite sections, add questions or set related topics');
    expect(row('sess-3:0')).toMatchObject({
      status: 'running',
      run_kind: 'supplement',
      attempts: 2,
      pages_created: created,
    });
    expect(() => backfill.supplement('sess-3:0', NOON)).toThrow(/running/);
    expect(supplementBasis().basis).toMatchObject({ kind: 'backfill', supplement: true, sessionId: 'sess-3' });

    finishTask(runIdentity('sess-3:0').taskId, 'completed');
    backfill.tick(NOON);
    expect(row('sess-3:0')).toMatchObject({ status: 'done', run_kind: 'supplement', pages_created: created });
    expect(backfill.queue(3, {}, NOON).map((q) => q.segment)).not.toContain('sess-3:0');
  });

  it('only appends conversation citations of its own discussion to a backfill question of its pages', () => {
    const { pageId, questionId } = firstRun();
    const chat = {
      kind: 'agreed' as const,
      agentGroupId: 'soul_agent',
      sessionId: 'sess-chat',
      messageId: 'in-chat-1',
      text: '好',
      at: NOON.toISOString(),
    };
    const other = createPage(db, { title: '树蛙', basis: chat }, NOON);
    citation('cit_other_page', other.pageId, 'conversation', { sessionId: 'sess-3', epoch: 0 }, 1);
    const foreign = addQuestion(
      db,
      { pageId: other.pageId, askedOn: '2026-10-03', question: '树蛙呢？', answered: false, basis: chat },
      NOON,
    );
    backfill.queue(1, {}, NOON);
    backfill.tick(NOON);
    const firstOfOther = backfill.basis(runIdentity('sess-2:0'), { taskId: runIdentity('sess-2:0').taskId }, NOON);
    finishTask(runIdentity('sess-2:0').taskId, 'completed');
    backfill.tick(NOON);

    backfill.supplement('sess-3:0', NOON);
    backfill.tick(NOON);
    const { basis } = supplementBasis();
    vi.spyOn(conversations, 'readConversation').mockReturnValue([
      {
        dir: 'in',
        seq: 1,
        epoch: 0,
        messageId: 'test-turn',
        role: 'user',
        text: 'A question?',
        timestamp: NOON.toISOString(),
        senderUserId: null,
      },
    ]);
    citation(
      'cit_turns',
      pageId,
      'conversation',
      { sessionId: 'sess-3', epoch: 0, refs: [{ dir: 'in', seq: 1 }], at: '2026-10-03T09:05:00.000Z' },
      2,
    );
    citation('cit_later_talk', pageId, 'conversation', { sessionId: 'sess-3', epoch: 1 }, 3);
    citation('cit_other_session', pageId, 'conversation', { sessionId: 'sess-2', epoch: 0 }, 4);
    citation('cit_article_2', pageId, 'library', { path: 'a.html', n: 2 }, 5);
    const questionsBefore = db
      .prepare('SELECT id, page_id, question, answered, answer FROM questions ORDER BY id')
      .all();

    const cite = (citations: unknown, id: unknown = questionId, b = basis) =>
      code(() => backfill.citeQuestion(b, { questionId: id, citations }, NOON));
    expect(cite(['cit_later_talk'])).toBe('invalid');
    expect(cite(['cit_other_session'])).toBe('invalid');
    expect(cite(['cit_article_2'])).toBe('invalid');
    expect(cite(['cit_other_page'])).toBe('foreign-citation');
    expect(cite([])).toBe('invalid');
    expect(cite(['cit_other_page'], foreign.questionId)).toBe('basis-rejected');
    expect(cite(['cit_turns'], 'q_invented')).toBe('question-not-found');
    expect(cite(['cit_turns'], questionId, firstOfOther)).toBe('basis-rejected');
    expect(cite(['cit_turns'], questionId, { ...firstOfOther, supplement: true })).toBe('basis-rejected');

    expect(backfill.citeQuestion(basis, { questionId, citations: ['cit_turns'] }, NOON)).toEqual({
      questionId,
      added: ['cit_turns'],
      citations: ['cit_article', 'cit_turns'],
    });
    expect(backfill.citeQuestion(basis, { questionId, citations: ['cit_turns'] }, NOON).added).toEqual([]);
    const stored = db.prepare('SELECT citation_ids FROM questions WHERE id = ?').get(questionId) as {
      citation_ids: string;
    };
    expect(JSON.parse(stored.citation_ids)).toEqual(['cit_article', 'cit_turns']);
    expect(db.prepare('SELECT id, page_id, question, answered, answer FROM questions ORDER BY id').all()).toEqual(
      questionsBefore,
    );
    expect(JSON.parse(row('sess-3:0').questions_cited)).toEqual([{ questionId, pageId, added: ['cit_turns'] }]);

    finishTask(runIdentity('sess-3:0').taskId, 'completed');
    backfill.tick(NOON);
    expect(backfill.done({}).find((s) => s.segment === 'sess-3:0')).toMatchObject({ questionsWithTurns: 1 });
    expect(code(() => backfill.basis(runIdentity('sess-3:0'), { taskId: basis.taskId }, NOON))).toBe('basis-rejected');
  });

  it('never retries a failed supplement as a first run; the operator can queue it again', () => {
    firstRun();
    backfill.supplement('sess-3:0', NOON);
    backfill.tick(NOON);
    finishTask(runIdentity('sess-3:0').taskId, 'failed');
    backfill.tick(NOON);
    expect(row('sess-3:0')).toMatchObject({ status: 'failed', run_kind: 'supplement' });
    expect(backfill.queue(3, {}, NOON).map((q) => q.segment)).toEqual(['sess-2:0', 'sess-1:0']);
    expect(backfill.supplement('sess-3:0', NOON)).toMatchObject({ segment: 'sess-3:0' });
    expect(row('sess-3:0')).toMatchObject({ status: 'queued', run_kind: 'supplement' });
  });

  it('refuses a segment that is not done or wrote no page, and while the backfill is off', () => {
    backfill.queue(2, {}, NOON);
    expect(() => backfill.supplement('sess-2:0', NOON)).toThrow(/queued/);
    backfill.tick(NOON);
    finishTask(runIdentity('sess-3:0').taskId, 'completed');
    backfill.tick(NOON);
    expect(() => backfill.supplement('sess-3:0', NOON)).toThrow(/wrote no page/);
    settings = { ...settings, on: false };
    expect(() => backfill.supplement('sess-3:0', NOON)).toThrow(/off/);
  });
});

describe('the backfill switch', () => {
  it('refuses the running task’s writes once off, stops it and starts nothing new', () => {
    backfill.queue(2, {}, NOON);
    backfill.tick(NOON);
    const id = runIdentity('sess-3:0');
    settings = { ...settings, on: false };
    expect(() => backfill.basis(id, { taskId: id.taskId }, NOON)).toThrow(/switched off/);
    backfill.tick(NOON);
    expect(stopped).toEqual([id.taskId]);
    expect(row('sess-3:0')).toMatchObject({ status: 'stopped', error: 'switched-off' });
    backfill.tick(NIGHT);
    expect(inserted).toHaveLength(1);
    expect(row('sess-2:0').status).toBe('queued');
    expect(() => backfill.queue(1, {}, NOON)).toThrow(/off/);
  });

  it('counts a task that ended after its write was refused as stopped, so its segment runs again', () => {
    backfill.queue(1, {}, NOON);
    backfill.tick(NOON);
    const id = runIdentity('sess-3:0');
    settings = { ...settings, on: false };
    expect(() => backfill.basis(id, { taskId: id.taskId }, NOON)).toThrow(/switched off/);
    finishTask(id.taskId, 'completed');
    settings = { ...settings, on: true };
    backfill.tick(NOON);
    expect(row('sess-3:0')).toMatchObject({ status: 'stopped', error: 'switched-off' });
    expect(backfill.queue(3, {}, NOON).map((q) => q.segment)).toContain('sess-3:0');
  });
});

describe('nightly runs', () => {
  it('start only at night, one at a time, up to the nightly limit', () => {
    settings = { ...settings, nightly: 2 };
    backfill.tick(NOON);
    expect(inserted).toHaveLength(0);
    for (let i = 0; i < 4; i += 1) {
      backfill.tick(NIGHT);
      const running = db.prepare(`SELECT task_id FROM backfill_segments WHERE status = 'running'`).all() as {
        task_id: string;
      }[];
      expect(running.length).toBeLessThanOrEqual(1);
      for (const r of running) finishTask(r.task_id, 'completed');
    }
    expect(inserted).toHaveLength(2);
    expect(row('sess-1:0')).toBeUndefined();
    backfill.tick(new Date(NIGHT.getTime() + 86_400_000));
    expect(inserted).toHaveLength(3);
  });

  it('is off with a nightly limit of 0, while a manual run still goes', () => {
    settings = { ...settings, nightly: 0 };
    backfill.tick(NIGHT);
    expect(inserted).toHaveLength(0);
    backfill.queue(1, {}, NOON);
    backfill.tick(NOON);
    expect(inserted).toHaveLength(1);
  });
});

describe('the backfill task prompt', () => {
  const row = {
    agent_group_id: 'qa_book_invented',
    session_id: 'sess-9',
    turn_from: 4,
    turn_to: 20,
    discussed_at: '2026-11-02T08:00:00.000Z',
  } as LedgerRow;
  const prompt = backfillPrompt(row, 'wiki-backfill-invented');

  it('asks for the conversation turns where each question was asked as its citation', () => {
    expect(prompt).toContain('Every question carries where it was asked');
    expect(prompt).toContain('conversation citation of the one or two turns in which the user asked it');
    expect(prompt).toContain('pass that citation id in citations');
    expect(prompt).toContain('cited to the conversation');
  });

  it('keeps one topic per page and leaves the language questions of reading out of every page', () => {
    expect(prompt).toContain('One page is one topic');
    expect(prompt).toContain('words, phrases, idioms and grammar the user asked about while reading are not topics');
    expect(prompt).toContain('do not put them into the page of another topic');
  });
});
