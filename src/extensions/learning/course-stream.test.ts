import fs from 'fs';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '../../shared/db/index.js';
import { ensureSchema } from '../../shared/db/session-db.js';
import type { AgentGroup } from '../../shared/types.js';
import { queryCourseDetail, queryCourseSectionDetail, queryCourseSections } from './course-read.js';
import { COURSE_STREAM_OVERLAP_MS, queryCourseStream, type CourseStreamItem } from './course-stream.js';
import { decodeCourseCursor } from './course-stream-cursor.js';
import { STALE_RUNTIME_LEARNING_SUPPRESSION_ID } from './delivery-policy.js';
import { webMirrorText, WEB_MIRROR_CONTENT_TYPE } from './course-web-message.js';
import type { LearningDomainAdapter } from './types.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TEST_ROOT = '/tmp/nanoclaw-course-stream-test';
const COURSE = 'course_runtime';

const adapter: LearningDomainAdapter = {
  schema_version: 1,
  id: COURSE,
  adapter_version: 'runtime-v1',
  label: 'Systems Thinking',
  course_plan_mode: 'runtime',
  learner_key: 'owner',
  learner_profile: {},
  anchor_goal: 'Learn systems',
  competence_model: [],
  concept_graph: {},
  knowledge_types: [],
  misconception_library: [],
  activity_generators: [],
  representation_rules: [],
  evidence_rules: [],
  epistemic_rules: [],
  safety_boundaries: [],
};

const group: AgentGroup = {
  id: COURSE,
  name: 'Course: Systems Thinking',
  folder: COURSE,
  created_at: '2026-07-01T00:00:00.000Z',
};

const deps = () => ({
  db: getDb(),
  groups: [group],
  loadAdapter: () => adapter,
  sessionDirFor: (groupId: string, sessionId: string) => path.join(TEST_ROOT, groupId, sessionId),
});

function insertSession(id: string, createdAt: string): string {
  getDb()
    .prepare(
      `INSERT INTO sessions (id, agent_group_id, logical_channel_id, status, container_status, created_at)
       VALUES (?, ?, ?, 'active', 'stopped', ?)`,
    )
    .run(id, COURSE, COURSE, createdAt);
  const dir = path.join(TEST_ROOT, COURSE, id);
  fs.mkdirSync(dir, { recursive: true });
  ensureSchema(path.join(dir, 'inbound.db'), 'inbound');
  ensureSchema(path.join(dir, 'outbound.db'), 'outbound');
  return dir;
}

let seq = 0;
function inbound(
  dir: string,
  row: { id: string; timestamp: string; content: unknown; channelType?: string | null },
): void {
  const db = new Database(path.join(dir, 'inbound.db'));
  db.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, channel_type, content)
     VALUES (?, ?, 'chat-sdk', ?, 'completed', ?, ?)`,
  ).run(row.id, (seq += 2), row.timestamp, row.channelType ?? 'telegram', JSON.stringify(row.content));
  db.close();
}

function outbound(
  dir: string,
  row: {
    id: string;
    timestamp: string;
    kind?: string;
    inReplyTo?: string | null;
    content: unknown;
    deliveredAt?: string;
    platformMessageId?: string;
  },
): void {
  const out = new Database(path.join(dir, 'outbound.db'));
  out
    .prepare('INSERT INTO messages_out (id, seq, timestamp, kind, content, in_reply_to) VALUES (?, ?, ?, ?, ?, ?)')
    .run(row.id, (seq += 2), row.timestamp, row.kind ?? 'chat', JSON.stringify(row.content), row.inReplyTo ?? null);
  out.close();
  if (row.deliveredAt) {
    const db = new Database(path.join(dir, 'inbound.db'));
    db.prepare(
      "INSERT INTO delivered (message_out_id, status, delivered_at, platform_message_id) VALUES (?, 'delivered', ?, ?)",
    ).run(row.id, row.deliveredAt, row.platformMessageId ?? null);
    db.close();
  }
}

const learner = (text: string, origin?: string) => ({
  schema: 'nanoclaw.inbound.v1',
  sender: { user_id: 'owner' },
  text,
  ...(origin ? { origin } : {}),
});

function teaching(summary: string, position: string): unknown {
  return {
    type: 'update_learning_state',
    update: {
      event: 'teaching_delivered',
      main_path_position: position,
      delivery: { kind: 'worked_example', summary, goal_ids: ['o1'] },
    },
  };
}

function insertCourse(): void {
  const db = getDb();
  db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
    group.id,
    group.name,
    group.folder,
    group.created_at,
  );
  db.prepare(
    "INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, 'front', ?, ?)",
  ).run(COURSE, group.name, COURSE, group.created_at);
  db.prepare(
    `INSERT INTO learning_courses
       (course_key, learner_key, status, version, purpose, outcomes_json, main_path_json,
        learning_preferences_json, latest_revision_summary, created_at, updated_at)
     VALUES (?, 'owner', 'active', 1, 'p', '[]', ?, '[]', '', ?, ?)`,
  ).run(
    COURSE,
    JSON.stringify([
      { id: 'm1', label: 'Stocks' },
      { id: 'm2', label: 'Loops' },
    ]),
    group.created_at,
    group.created_at,
  );
}

function seedConversation(): string {
  const dir = insertSession('s1', '2026-08-01T09:00:00.000Z');
  inbound(dir, { id: 'q1', timestamp: '2026-08-01T10:00:00.000Z', content: learner('What is a stock?') });
  outbound(dir, {
    id: 'fig-1',
    kind: 'widget_attachment',
    timestamp: '2026-08-01T10:00:04.000Z',
    content: { widget_id: 'w-stock', title: 'Bathtub' },
  });
  outbound(dir, {
    id: 'a1',
    timestamp: '2026-08-01T10:00:05.000Z',
    inReplyTo: 'q1',
    content: { text: 'A stock accumulates.' },
    deliveredAt: '2026-08-01 10:00:06',
  });
  outbound(dir, {
    id: 'cmd1',
    kind: 'learning_command',
    timestamp: '2026-08-01T10:00:05.500Z',
    inReplyTo: 'q1',
    content: teaching('Stocks accumulate', 'm1'),
  });

  inbound(dir, {
    id: 'q2',
    timestamp: '2026-08-01T10:10:00.000Z',
    content: learner('And a flow?', 'web'),
  });
  outbound(dir, {
    id: 'mirror-1',
    timestamp: '2026-08-01T10:10:01.000Z',
    content: { type: WEB_MIRROR_CONTENT_TYPE, text: webMirrorText('And a flow?') },
    deliveredAt: '2026-08-01T10:10:02.000Z',
  });
  outbound(dir, {
    id: 'a2',
    timestamp: '2026-08-01T10:10:05.000Z',
    inReplyTo: 'q2',
    content: { text: 'A flow changes a stock.' },
    deliveredAt: '2026-08-01T10:10:06.000Z',
  });
  outbound(dir, {
    id: 'cmd2',
    kind: 'learning_command',
    timestamp: '2026-08-01T10:10:05.500Z',
    inReplyTo: 'q2',
    content: teaching('Flows change stocks', 'm1'),
  });
  outbound(dir, { id: 'a3', timestamp: '2026-08-01T10:30:00.000Z', inReplyTo: 'nav', content: { text: 'Draft' } });

  inbound(dir, {
    id: 'ln-h1-tok1',
    timestamp: '2026-08-01T10:20:00.000Z',
    content: { type: 'learning_navigation', text: '[LEARNING NAVIGATION]' },
  });
  const db = getDb();
  db.prepare(
    `INSERT INTO learning_handoffs
       (id, course_key, learner_key, agent_group_id, session_id, message_out_id, frontier_version, episode_version,
        continuation_mode, auto_remaining, status, selected_action_key, created_at, completed_at)
     VALUES ('h1', ?, 'owner', ?, 's1', 'out-h1', 0, 0, 'manual', 0, 'completed', 'continue',
             '2026-08-01T10:15:00.000Z', '2026-08-01T10:20:00.000Z')`,
  ).run(COURSE, COURSE);
  db.prepare(
    `INSERT INTO learning_handoff_actions
       (token, handoff_id, action_key, label, selected_label, status, callback_query_id, consumed_at)
     VALUES ('tok1', 'h1', 'continue', 'Continue', '继续下一讲', 'completed', 'web:tok1', '2026-08-01T10:20:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO learning_activities
       (id, course_key, learner_key, agent_group_id, session_id, message_out_id, move, manifest_json,
        frontier_version, status, created_at)
     VALUES ('la-1', ?, 'owner', ?, 's1', 'out-card', 'predict', ?, 0, 'completed', '2026-08-01T10:40:00.000Z')`,
  ).run(COURSE, COURSE, JSON.stringify({ title: 'Real return', prompt: 'Up or down?' }));
  db.prepare(
    `INSERT INTO learning_actions (token, activity_id, action_key, label, selected_label, value_json, status,
                                    callback_query_id, consumed_at)
     VALUES ('opt-up', 'la-1', 'up', 'Up', 'Up', '"up"', 'completed', 'cb-1', '2026-08-01T10:41:00.000Z'),
            ('opt-down', 'la-1', 'down', 'Down', 'Down', '"down"', 'stale', NULL, NULL)`,
  ).run();
  outbound(dir, {
    id: 'out-card',
    kind: 'learning_activity',
    timestamp: '2026-08-01T10:40:00.000Z',
    content: { type: 'learning_activity' },
    deliveredAt: '2026-08-01T10:40:01.000Z',
  });
  return dir;
}

const kinds = (items: CourseStreamItem[]) => items.map((item) => `${item.kind}:${item.id}`);

beforeEach(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  initMigratedTestDb();
  insertCourse();
  seq = 0;
});

afterEach(() => {
  closeDb();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('course stream', () => {
  it('lists what the learner can see in the order it became visible, with origins and figures', () => {
    seedConversation();

    const result = queryCourseStream(COURSE, {}, deps());

    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(kinds(result.body.items)).toEqual([
      'learner_message:q1',
      'tutor_message:a1',
      'learner_message:q2',
      'tutor_message:a2',
      'selection:selection:tok1',
      'practice_card:card:la-1',
      'practice_answer:answer:opt-up',
    ]);
    const byId = Object.fromEntries(result.body.items.map((item) => [item.id, item]));
    expect(byId.q1).toMatchObject({ origin: 'telegram', text: 'What is a stock?' });
    expect(byId.q2).toMatchObject({ origin: 'web', text: 'And a flow?' });
    expect(byId.a1).toMatchObject({
      figures: [{ widgetId: 'w-stock', title: 'Bathtub' }],
      at: '2026-08-01T10:00:06.000Z',
    });
    expect(byId['selection:tok1']).toMatchObject({ label: '继续下一讲', origin: 'web' });
    expect(byId['answer:opt-up']).toMatchObject({ label: 'Up', origin: 'telegram' });
    expect(byId['card:la-1']).toMatchObject({ title: 'Real return', options: ['Up', 'Down'] });
  });

  it('leaves out the Host mirror line, the synthetic wake rows and a reply that is not delivered', () => {
    seedConversation();
    const result = queryCourseStream(COURSE, {}, deps());
    if (result.status !== 200) throw new Error('stream failed');
    const text = JSON.stringify(result.body.items);
    expect(text).not.toContain('mirror-1');
    expect(text).not.toContain('LEARNING NAVIGATION');
    expect(text).not.toContain('Draft');
    expect(text).not.toContain('在网页上问');
  });

  it('puts each item in the section its turn produced', () => {
    seedConversation();
    const { sections } = queryCourseSections(COURSE, deps())!;
    expect(sections.map((section) => section.sourceMessageId)).toEqual(['q1', 'q2']);
    const [first, second] = sections;

    const result = queryCourseStream(COURSE, {}, deps());
    if (result.status !== 200) throw new Error('stream failed');
    const sectionOf = Object.fromEntries(result.body.items.map((item) => [item.id, item.sectionId]));
    expect(sectionOf.q1).toBe(first.id);
    expect(sectionOf.a1).toBe(first.id);
    expect(sectionOf.q2).toBe(second.id);
    expect(sectionOf.a2).toBe(second.id);
    expect(sectionOf['selection:tok1']).toBe(second.id);
    expect(sectionOf['card:la-1']).toBe(second.id);
  });

  it('places a selection in the section it started once the tutor has answered it', () => {
    const dir = seedConversation();
    outbound(dir, {
      id: 'a4',
      timestamp: '2026-08-01T10:21:00.000Z',
      inReplyTo: 'ln-h1-tok1',
      content: { text: 'Next: delays.' },
      deliveredAt: '2026-08-01T10:21:01.000Z',
    });
    outbound(dir, {
      id: 'cmd4',
      kind: 'learning_command',
      timestamp: '2026-08-01T10:21:00.500Z',
      inReplyTo: 'ln-h1-tok1',
      content: teaching('Delays', 'm2'),
    });

    const { sections } = queryCourseSections(COURSE, deps())!;
    const third = sections.find((section) => section.sourceMessageId === 'ln-h1-tok1');
    const result = queryCourseStream(COURSE, {}, deps());
    if (result.status !== 200) throw new Error('stream failed');
    const sectionOf = Object.fromEntries(result.body.items.map((item) => [item.id, item.sectionId]));
    expect(third).toBeDefined();
    expect(sectionOf['selection:tok1']).toBe(third!.id);
    expect(sectionOf.a4).toBe(third!.id);
  });

  it('resumes from a cursor, page by page, without losing or reordering anything', () => {
    seedConversation();
    const all = queryCourseStream(COURSE, {}, deps());
    if (all.status !== 200) throw new Error('stream failed');

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let round = 0; round < 10; round += 1) {
      const page = queryCourseStream(COURSE, { cursor, limit: 2 }, deps());
      if (page.status !== 200) throw new Error('stream failed');
      for (const item of page.body.items) if (!seen.includes(item.id)) seen.push(item.id);
      cursor = page.body.cursor;
      if (!page.body.hasMore) break;
    }
    expect(seen).toEqual(all.body.items.map((item) => item.id));

    const caughtUp = queryCourseStream(COURSE, { cursor: all.body.cursor }, deps());
    if (caughtUp.status !== 200) throw new Error('stream failed');
    expect(caughtUp.body.cursor).toBe(all.body.cursor);
    expect(caughtUp.body.hasMore).toBe(false);
  });

  it('returns a message recorded late with an earlier time, and a reply delivered after the cursor', () => {
    const dir = seedConversation();
    const first = queryCourseStream(COURSE, {}, deps());
    if (first.status !== 200) throw new Error('stream failed');
    const cursorAt = decodeCourseCursor(first.body.cursor!)!.at;

    const early = new Date(Date.parse(cursorAt) - COURSE_STREAM_OVERLAP_MS / 3).toISOString();
    inbound(dir, { id: 'late-1', timestamp: early, content: learner('late message') });
    outbound(dir, {
      id: 'a-late',
      timestamp: '2026-08-01T10:30:00.000Z',
      inReplyTo: 'q2',
      content: { text: 'Finished writing.' },
      deliveredAt: new Date(Date.parse(cursorAt) + 60_000).toISOString(),
    });

    const next = queryCourseStream(COURSE, { cursor: first.body.cursor }, deps());
    if (next.status !== 200) throw new Error('stream failed');
    const ids = next.body.items.map((item) => item.id);
    expect(ids).toContain('late-1');
    expect(ids.at(-1)).toBe('a-late');
    expect(next.body.cursor).not.toBe(first.body.cursor);
  });

  it('refuses a malformed cursor and an unknown course', () => {
    seedConversation();
    expect(queryCourseStream(COURSE, { cursor: '!!not-a-cursor' }, deps())).toEqual({
      status: 400,
      body: { error: 'invalid_cursor' },
    });
    expect(queryCourseStream('missing', {}, deps())).toEqual({ status: 404, body: { error: 'course_not_found' } });
  });

  it('answers an empty course with no cursor', () => {
    insertSession('s1', '2026-08-01T09:00:00.000Z');
    const result = queryCourseStream(COURSE, {}, deps());
    expect(result).toMatchObject({ status: 200, body: { items: [], cursor: null, hasMore: false } });
  });
});

describe('the Host mirror line of a web message', () => {
  it('does not count as study time: a mirror between two distant messages bridges nothing', () => {
    const dir = insertSession('s1', '2026-08-01T09:00:00.000Z');
    inbound(dir, { id: 'q1', timestamp: '2026-08-01T10:00:00.000Z', content: learner('first') });
    outbound(dir, {
      id: 'mirror-1',
      timestamp: '2026-08-01T10:10:00.000Z',
      content: { type: WEB_MIRROR_CONTENT_TYPE, text: webMirrorText('second') },
      deliveredAt: '2026-08-01T10:10:01.000Z',
    });
    inbound(dir, { id: 'q2', timestamp: '2026-08-01T10:20:00.000Z', content: learner('second', 'web') });

    const detail = queryCourseDetail(COURSE, { ...deps(), nowMs: Date.parse('2026-08-02T00:00:00.000Z') });

    expect(detail?.studyTime.last7dMinutes).toBe(0);
  });

  it('is not part of the section reading of the turn it follows', () => {
    const dir = insertSession('s1', '2026-08-01T09:00:00.000Z');
    inbound(dir, { id: 'q1', timestamp: '2026-08-01T10:00:00.000Z', content: learner('first', 'web') });
    outbound(dir, {
      id: 'mirror-1',
      timestamp: '2026-08-01T10:00:01.000Z',
      inReplyTo: 'q1',
      content: { type: WEB_MIRROR_CONTENT_TYPE, text: webMirrorText('first') },
      deliveredAt: '2026-08-01T10:00:02.000Z',
    });
    outbound(dir, {
      id: 'a1',
      timestamp: '2026-08-01T10:00:05.000Z',
      inReplyTo: 'q1',
      content: { text: 'Answer.' },
      deliveredAt: '2026-08-01T10:00:06.000Z',
    });
    outbound(dir, {
      id: 'cmd1',
      kind: 'learning_command',
      timestamp: '2026-08-01T10:00:05.500Z',
      inReplyTo: 'q1',
      content: teaching('Answered', 'm1'),
    });

    const [section] = queryCourseSections(COURSE, deps())!.sections;
    const detail = queryCourseSectionDetail(COURSE, section.id, deps());

    expect(detail?.conversation.map((message) => message.id)).toEqual(['q1', 'a1']);
    expect(section.conversationTurnCount).toBe(2);
  });
});

describe('a reply the learner never received', () => {
  it('leaves a superseded turn out of the stream and keeps the next real turn', () => {
    const dir = insertSession('s1', '2026-08-01T09:00:00.000Z');
    inbound(dir, { id: 'q1', timestamp: '2026-08-01T10:00:00.000Z', content: learner('first') });
    outbound(dir, {
      id: 'fig-stale',
      kind: 'widget_attachment',
      timestamp: '2026-08-01T10:00:04.000Z',
      content: { widget_id: 'w-stale', title: 'Stale figure' },
    });
    outbound(dir, {
      id: 'a-stale',
      timestamp: '2026-08-01T10:00:05.000Z',
      inReplyTo: 'q1',
      content: { text: 'Superseded lecture text.' },
      deliveredAt: '2026-08-01T10:00:06.000Z',
      platformMessageId: STALE_RUNTIME_LEARNING_SUPPRESSION_ID,
    });
    inbound(dir, { id: 'q2', timestamp: '2026-08-01T10:01:00.000Z', content: learner('second') });
    outbound(dir, {
      id: 'a-real',
      timestamp: '2026-08-01T10:01:05.000Z',
      inReplyTo: 'q2',
      content: { text: 'The real answer.' },
      deliveredAt: '2026-08-01T10:01:06.000Z',
      platformMessageId: 'telegram:-100:9',
    });

    const result = queryCourseStream(COURSE, {}, deps());
    if (result.status !== 200) throw new Error('stream failed');

    expect(kinds(result.body.items)).toEqual(['learner_message:q1', 'learner_message:q2', 'tutor_message:a-real']);
    expect(JSON.stringify(result.body.items)).not.toContain('Superseded');
    const real = result.body.items.find((item) => item.id === 'a-real');
    expect(real).toMatchObject({ figures: [] });
  });
});

describe('files the tutor sent', () => {
  function seedFiles(): void {
    const dir = insertSession('s1', '2026-08-01T09:00:00.000Z');
    inbound(dir, { id: 'q1', timestamp: '2026-08-01T10:00:00.000Z', content: learner('Show me the table') });
    outbound(dir, {
      id: 'img-1',
      timestamp: '2026-08-01T10:00:03.000Z',
      inReplyTo: 'q1',
      content: { text: 'Table 1 | Fig 2.7', files: ['fig-2-7.png', 'fig-2-7.png', 'notes.pdf'] },
      deliveredAt: '2026-08-01T10:00:04.000Z',
    });
    outbound(dir, {
      id: 'img-2',
      timestamp: '2026-08-01T10:00:04.500Z',
      inReplyTo: 'q1',
      content: { text: '', files: ['Chart.JPG', '../escape.png', 'a/b.png', '..', 42] },
      deliveredAt: '2026-08-01T10:00:05.000Z',
    });
    outbound(dir, {
      id: 'empty',
      timestamp: '2026-08-01T10:00:04.700Z',
      inReplyTo: 'q1',
      content: { text: '  ', files: ['../only-unsafe.png'] },
      deliveredAt: '2026-08-01T10:00:05.200Z',
    });
    outbound(dir, {
      id: 'a1',
      timestamp: '2026-08-01T10:00:06.000Z',
      inReplyTo: 'q1',
      content: { text: 'Read the three columns.' },
      deliveredAt: '2026-08-01T10:00:07.000Z',
    });
    outbound(dir, {
      id: 'cmd1',
      kind: 'learning_command',
      timestamp: '2026-08-01T10:00:06.500Z',
      inReplyTo: 'q1',
      content: teaching('Attribute types', 'm1'),
    });
  }

  it('carries the files of each reply in the stream, keeps a reply that only sent files, and drops unsafe names', () => {
    seedFiles();
    const result = queryCourseStream(COURSE, {}, deps());
    if (result.status !== 200) throw new Error('stream failed');

    expect(kinds(result.body.items)).toEqual([
      'learner_message:q1',
      'tutor_message:img-1',
      'tutor_message:img-2',
      'tutor_message:a1',
    ]);
    const byId = Object.fromEntries(result.body.items.map((item) => [item.id, item]));
    expect(byId['img-1']).toMatchObject({
      text: 'Table 1 | Fig 2.7',
      sessionId: 's1',
      files: [
        { name: 'fig-2-7.png', kind: 'image' },
        { name: 'notes.pdf', kind: 'file' },
      ],
    });
    expect(byId['img-2']).toMatchObject({ text: '', files: [{ name: 'Chart.JPG', kind: 'image' }] });
    expect(byId.a1).toMatchObject({ files: [] });
  });

  it('carries the same files in the section reading', () => {
    seedFiles();
    const [section] = queryCourseSections(COURSE, deps())!.sections;
    const detail = queryCourseSectionDetail(COURSE, section.id, deps());

    expect(detail?.section.sessionId).toBe('s1');
    expect(detail?.conversation.map((message) => [message.id, message.files ?? []])).toEqual([
      ['q1', []],
      [
        'img-1',
        [
          { name: 'fig-2-7.png', kind: 'image' },
          { name: 'notes.pdf', kind: 'file' },
        ],
      ],
      ['img-2', [{ name: 'Chart.JPG', kind: 'image' }]],
      ['a1', []],
    ]);
  });

  it('does not make a reply that only sent files the text of a section', () => {
    seedFiles();
    const sections = queryCourseSections(COURSE, deps())!.sections;
    expect(sections.map((section) => section.summary)).toEqual(['Attribute types']);
  });
});
