import fs from 'fs';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '../../shared/db/index.js';
import { ensureSchema } from '../../shared/db/session-db.js';
import type { LearningDomainAdapter } from './types.js';
import type { AgentGroup } from '../../shared/types.js';
import { USAGE_ACCOUNTING_CUTOVER_AT } from '../../shared/config.js';
import {
  buildLearningGraph,
  queryCourseDetail,
  queryCourseList,
  queryCourseSectionDetail,
  type LearnedSectionSummary,
} from './course-read.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TEST_ROOT = '/tmp/nanoclaw-course-read-test';
const NOW = Date.parse('2026-08-01T12:00:00.000Z');

const runtimeAdapter: LearningDomainAdapter = {
  schema_version: 1,
  id: 'course_runtime',
  adapter_version: 'runtime-v1',
  label: 'Systems Thinking',
  course_plan_mode: 'runtime',
  learner_key: 'owner',
  learner_profile: { scope: 'owner' },
  anchor_goal: 'Waiting for a plan',
  competence_model: [],
  concept_graph: {},
  knowledge_types: [],
  misconception_library: [],
  activity_generators: [],
  representation_rules: ['Use one concrete system before abstraction.'],
  evidence_rules: ['Correct the mechanism before the vocabulary.'],
  epistemic_rules: [],
  safety_boundaries: [],
};

const staticAdapter: LearningDomainAdapter = {
  ...runtimeAdapter,
  id: 'course_static',
  label: 'Economics Literacy',
  course_plan_mode: 'static',
  learner_key: 'learner-1',
  learner_profile: { explanation_language: ['zh-CN', 'en terms'], formalism: 'minimal' },
  anchor_goal: 'Build practical economics literacy.',
  course_design: {
    outcomes: [{ id: 'o1', description: 'Explain causal mechanisms.' }],
    main_path: [{ id: 'm1', label: 'Economic thinking', concepts: ['trade-off'] }],
    navigation_rules: [],
    assessment_rules: [],
  },
  initial_frontier: {
    main_path_position: 'm1',
    focus_outcomes: ['o1'],
  },
};

const groups: AgentGroup[] = [
  {
    id: 'course_runtime',
    name: 'Course: Systems Thinking',
    folder: 'course_runtime',
    created_at: '2026-07-01T00:00:00.000Z',
  },
  {
    id: 'course_static',
    name: 'QA: economics',
    folder: 'course_static',
    created_at: '2026-06-01T00:00:00.000Z',
  },
  {
    id: 'general',
    name: 'General QA',
    folder: 'general',
    created_at: '2026-05-01T00:00:00.000Z',
  },
];

function loadAdapter(group: AgentGroup): LearningDomainAdapter | null {
  if (group.id === 'course_runtime') return runtimeAdapter;
  if (group.id === 'course_static') return staticAdapter;
  return null;
}

function insertGroupAndChannel(group: AgentGroup): void {
  const db = getDb();
  db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
    group.id,
    group.name,
    group.folder,
    group.created_at,
  );
  if (group.id.startsWith('course_')) {
    db.prepare(
      "INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, 'front', ?, ?)",
    ).run(group.id, group.name, group.id, group.created_at);
  }
}

function insertRuntimeCourse(status: 'planning' | 'active' = 'active'): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO learning_courses
         (course_key, learner_key, status, version, purpose, outcomes_json,
          main_path_json, learning_preferences_json, latest_revision_summary,
          created_at, updated_at)
       VALUES (?, 'owner', ?, 3, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'course_runtime',
    status,
    'Learn to reason about systems.',
    JSON.stringify([{ id: 'o1', description: 'Trace feedback loops.' }]),
    JSON.stringify([
      { id: 'm1', label: 'Stocks and flows' },
      { id: 'm2', label: 'Feedback loops' },
    ]),
    JSON.stringify(['Use diagrams before equations.', 'Correct causal direction explicitly.']),
    'Moved feedback loops earlier.',
    '2026-07-01T00:00:00.000Z',
    '2026-08-01T10:00:00.000Z',
  );
  if (status === 'active') {
    db.prepare(
      `INSERT INTO learning_course_stages
         (id, course_key, learner_key, stage_key, ordinal, title, status,
          entry_kind, course_version, purpose, outcomes_json, main_path_json,
          learning_preferences_json, started_at, created_at, updated_at)
       SELECT 'stage-runtime', course_key, learner_key, 'systems-foundation', 1,
              'Systems foundation', 'active', 'initial', version, purpose,
              outcomes_json, main_path_json, learning_preferences_json,
              created_at, created_at, updated_at
         FROM learning_courses WHERE course_key = 'course_runtime' AND learner_key = 'owner'`,
    ).run();
  }
}

function insertFrontier(): void {
  getDb()
    .prepare(
      `INSERT INTO learning_frontiers
         (course_key, learner_key, adapter_id, adapter_version,
          main_path_position, focus_outcomes_json, detour_stack_json,
          last_delivery_json, created_at, updated_at)
       VALUES (?, 'owner', ?, '1', 'm2', ?, ?, ?, ?, ?)`,
    )
    .run(
      'course_runtime',
      'course_runtime',
      JSON.stringify(['o1']),
      JSON.stringify([]),
      JSON.stringify({ summary: 'Compared reinforcing and balancing loops.' }),
      '2026-07-01T00:00:00.000Z',
      '2026-08-01T11:00:00.000Z',
    );
}

function insertSession(id: string, createdAt: string): string {
  getDb()
    .prepare(
      `INSERT INTO sessions
         (id, agent_group_id, logical_channel_id, status, container_status, created_at)
       VALUES (?, 'course_runtime', 'course_runtime', 'closed', 'stopped', ?)`,
    )
    .run(id, createdAt);
  const dir = path.join(TEST_ROOT, 'course_runtime', id);
  fs.mkdirSync(dir, { recursive: true });
  ensureSchema(path.join(dir, 'inbound.db'), 'inbound');
  ensureSchema(path.join(dir, 'outbound.db'), 'outbound');
  return dir;
}

function insertInbound(dir: string, id: string, timestamp: string, text: string, synthetic = false, seq = 2): void {
  const db = new Database(path.join(dir, 'inbound.db'));
  db.prepare(
    `INSERT INTO messages_in
       (id, seq, kind, timestamp, status, content)
     VALUES (?, ?, 'chat-sdk', ?, 'completed', ?)`,
  ).run(
    id,
    seq,
    timestamp,
    JSON.stringify(
      synthetic
        ? { type: 'learning_navigation', text }
        : { schema: 'nanoclaw.inbound.v1', sender: { user_id: 'owner' }, text },
    ),
  );
  db.close();
}

function insertOutbound(
  dir: string,
  row: { id: string; seq: number; timestamp: string; kind: string; inReplyTo?: string | null; content: unknown },
): void {
  const db = new Database(path.join(dir, 'outbound.db'));
  db.prepare(
    `INSERT INTO messages_out (id, seq, timestamp, kind, content, in_reply_to)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.seq,
    row.timestamp,
    row.kind,
    typeof row.content === 'string' ? row.content : JSON.stringify(row.content),
    row.inReplyTo ?? null,
  );
  db.close();
}

function teachingCommand(summary: string, pathPosition: string, expectedEpisodeVersion = 0): unknown {
  return {
    type: 'update_learning_state',
    update: {
      event: 'teaching_delivered',
      expected_episode_version: expectedEpisodeVersion,
      main_path_position: pathPosition,
      related_concepts: ['feedback'],
      delivery: { kind: 'worked_example', summary, goal_ids: ['o1'] },
    },
  };
}

function insertTeachingTransition(episodeVersion: number, createdAt: string): void {
  getDb()
    .prepare(
      `INSERT INTO learning_state_transitions
         (id, course_key, learner_key, episode_version, from_phase, to_phase, event, created_at)
       VALUES (?, 'course_runtime', 'owner', ?, 'ready', 'ready', 'teaching_delivered', ?)`,
    )
    .run(`transition-${episodeVersion}`, episodeVersion, createdAt);
}

beforeEach(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  initMigratedTestDb();
  for (const group of groups) insertGroupAndChannel(group);
});

afterEach(() => {
  closeDb();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('course list and current position', () => {
  it('includes runtime and static courses, excludes ordinary groups, and never derives completion or mastery', () => {
    insertRuntimeCourse();
    insertFrontier();
    const dir = insertSession('s1', '2026-08-01T10:30:00.000Z');
    insertOutbound(dir, {
      id: 'reply-1',
      seq: 1,
      timestamp: '2026-08-01T10:59:59.000Z',
      kind: 'chat',
      inReplyTo: 'user-1',
      content: { text: 'A balancing loop counteracts change.' },
    });
    insertOutbound(dir, {
      id: 'lesson-1',
      seq: 2,
      timestamp: '2026-08-01T11:00:00.000Z',
      kind: 'learning_command',
      inReplyTo: 'user-1',
      content: teachingCommand('Explained balancing feedback.', 'm2'),
    });
    getDb()
      .prepare(
        `INSERT INTO learning_state_transitions
           (id, course_key, learner_key, episode_version, from_phase, to_phase, event, created_at)
         VALUES ('t1', 'course_runtime', 'owner', 1, 'ready', 'ready', 'teaching_delivered', ?)`,
      )
      .run('2026-08-01T11:00:00.000Z');
    getDb()
      .prepare(
        `INSERT INTO usage_turns
           (usage_uuid, created_at, agent_group_id, session_id, provider, model_id,
            tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
            cost_usd, cost_estimated)
         VALUES ('list-u1', '2026-08-01T11:01:00.000Z', 'course_runtime', 's1',
                 'claude', 'opus', 120, 30, 0, 0, 0.25, 0)`,
      )
      .run();

    const result = queryCourseList({
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(result.courses.map((course) => course.courseKey)).toEqual(['course_runtime', 'course_static']);
    expect(result.courses[0]).toMatchObject({
      lifecycleStatus: 'active',
      purpose: 'Learn to reason about systems.',
      learnedSectionCount: 1,
      currentPosition: {
        pathEntryId: 'm2',
        pathEntryLabel: 'Feedback loops',
        lastDeliverySummary: 'Compared reinforcing and balancing loops.',
      },
      usage: {
        allTime: { tokensIn: 120, tokensOut: 30, costUsd: 0.25, turnCount: 1 },
        last7d: { tokensIn: 120, tokensOut: 30, costUsd: 0.25, turnCount: 1 },
      },
    });
    expect(result.courses[1]).toMatchObject({
      planMode: 'static',
      lifecycleStatus: 'active',
      currentPosition: { pathEntryId: 'm1', pathEntryLabel: 'Economic thinking' },
    });
    const wire = JSON.stringify(result).toLowerCase();
    expect(wire).not.toContain('percent');
    expect(wire).not.toContain('mastery');
    expect(wire).not.toContain('completion');
  });

  it('renders a runtime course in planning without inventing a path position', () => {
    insertRuntimeCourse('planning');
    const detail = queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(detail?.currentPosition).toMatchObject({ state: 'planning', pathEntryId: null, pathEntryLabel: null });
    expect(detail?.sections).toEqual([]);
  });
});

describe('learned-section projection', () => {
  it('creates one chronological node per visible state-bearing lesson regardless of state acceptance', () => {
    insertRuntimeCourse();
    insertFrontier();
    const first = insertSession('s1', '2026-07-30T00:00:00.000Z');
    const second = insertSession('s2', '2026-07-31T00:00:00.000Z');
    insertInbound(first, 'user-1', '2026-07-30T01:00:00.000Z', 'Please explain feedback loops.');
    insertOutbound(first, {
      id: 'greeting',
      seq: 1,
      timestamp: '2026-07-30T00:30:00.000Z',
      kind: 'chat',
      content: { text: 'Hello' },
    });
    insertOutbound(first, {
      id: 'reply-1',
      seq: 2,
      timestamp: '2026-07-30T01:00:30.000Z',
      kind: 'chat',
      inReplyTo: 'user-1',
      content: { text: 'A reinforcing loop amplifies its initial change.' },
    });
    insertOutbound(first, {
      id: 'lesson-1',
      seq: 3,
      timestamp: '2026-07-30T01:01:00.000Z',
      kind: 'learning_command',
      inReplyTo: 'user-1',
      content: teachingCommand('Explained reinforcing feedback with a savings example.', 'm1'),
    });
    insertOutbound(first, {
      id: 'course-update',
      seq: 5,
      timestamp: '2026-07-30T01:02:00.000Z',
      kind: 'learning_command',
      inReplyTo: 'user-1',
      content: { type: 'update_learning_course', update: { action: 'revise' } },
    });
    insertOutbound(first, {
      id: 'rejected-stale-lesson',
      seq: 6,
      timestamp: '2026-07-30T01:02:30.000Z',
      kind: 'learning_command',
      inReplyTo: 'user-1',
      content: teachingCommand('This stale retry must not become a learned section.', 'm1'),
    });
    insertOutbound(first, {
      id: 'malformed',
      seq: 7,
      timestamp: '2026-07-30T01:03:00.000Z',
      kind: 'learning_command',
      content: '{bad-json',
    });
    insertOutbound(first, {
      id: 'unpaired-lesson',
      seq: 8,
      timestamp: '2026-07-30T01:04:00.000Z',
      kind: 'learning_command',
      inReplyTo: 'user-without-visible-reply',
      content: teachingCommand('This unpaired command must not become a learned section.', 'm1'),
    });
    insertInbound(second, 'nav-1', '2026-07-31T01:00:00.000Z', '[LEARNING NAVIGATION]', true);
    insertOutbound(second, {
      id: 'reply-2',
      seq: 2,
      timestamp: '2026-07-31T01:00:30.000Z',
      kind: 'chat-sdk',
      inReplyTo: 'nav-1',
      content: { markdown: 'Reinforcing and balancing loops move in opposite directions.' },
    });
    insertOutbound(second, {
      id: 'lesson-2',
      seq: 3,
      timestamp: '2026-07-31T01:01:00.000Z',
      kind: 'learning_command',
      inReplyTo: 'nav-1',
      content: teachingCommand('Compared reinforcing and balancing feedback.', 'm2', 1),
    });
    const detail = queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(detail?.sections.map((section) => [section.id, section.ordinal, section.pathEntryLabel])).toEqual([
      ['lesson-1', 1, 'Stocks and flows'],
      ['lesson-2', 2, 'Feedback loops'],
    ]);
    expect(detail?.sections.map((section) => [section.conversationTurnCount, section.assessmentStatus])).toEqual([
      [2, 'not_recorded'],
      [1, 'not_recorded'],
    ]);
    expect(detail?.edges).toEqual([
      {
        id: 'main:lesson-1:lesson-2',
        source: 'lesson-1',
        target: 'lesson-2',
        kind: 'main',
      },
    ]);
    expect(detail?.activeStage).toMatchObject({
      stageKey: 'systems-foundation',
      ordinal: 1,
      title: 'Systems foundation',
      status: 'active',
      moduleCount: 2,
      outcomeCount: 1,
    });
    expect(detail?.stages).toHaveLength(1);
  });

  it('includes legacy detours and unified learning turns instead of filtering them out', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    insertOutbound(dir, {
      id: 'detour-reply',
      seq: 1,
      timestamp: '2026-07-30T01:00:00.000Z',
      kind: 'chat',
      inReplyTo: 'user-detour',
      content: { text: 'This map detour explains why the route follows coastlines.' },
    });
    insertOutbound(dir, {
      id: 'detour-command',
      seq: 2,
      timestamp: '2026-07-30T01:00:01.000Z',
      kind: 'learning_command',
      inReplyTo: 'user-detour',
      content: {
        type: 'update_learning_state',
        update: {
          event: 'enter_detour',
          expected_episode_version: 0,
          main_path_position: 'm1',
          detour_question: 'Why the coast?',
        },
      },
    });
    insertOutbound(dir, {
      id: 'atomic-turn',
      seq: 3,
      timestamp: '2026-07-30T01:01:00.000Z',
      kind: 'chat',
      inReplyTo: 'user-next',
      content: {
        type: 'learning_turn',
        text: 'The next map connects migration routes to changing sea levels.',
        learning_turn: {
          state_update: {
            event: 'teaching_delivered',
            expected_episode_version: 1,
            delivery: { kind: 'teaching', summary: 'Connected routes and sea levels.', goal_ids: ['o1'] },
          },
        },
      },
    });
    const detail = queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(detail?.sections.map((section) => [section.id, section.deliveryKind])).toEqual([
      ['detour-command', 'enter_detour'],
      ['atomic-turn', 'teaching'],
    ]);
    expect(detail?.sections.map((section) => [section.id, section.pathEntryLabel, section.branchLabel])).toEqual([
      ['detour-command', 'Stocks and flows', 'Why the coast?'],
      ['atomic-turn', 'Stocks and flows', 'Why the coast?'],
    ]);
  });

  it('replays the main-path position over turns that omit it', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    const turns: Array<[string, string | undefined, string]> = [
      ['teaching_delivered', undefined, 'before-any-position'],
      ['teaching_delivered', 'm1', 'explicit-first'],
      ['teaching_delivered', undefined, 'inherits-first'],
      ['advance_main_path', 'm2', 'advance'],
      ['teaching_delivered', undefined, 'inherits-advance'],
      ['enter_detour', undefined, 'detour-open'],
      ['teaching_delivered', undefined, 'detour-teaching'],
      ['return_to_main', undefined, 'detour-return'],
      ['teaching_delivered', 'not-in-path', 'unknown-id'],
      ['teaching_delivered', 'm1', 'explicit-wins'],
      ['enter_detour', undefined, 'detour-two'],
      ['teaching_delivered', 'm2', 'moves-inside-detour'],
      ['return_to_main', undefined, 'restores-pre-detour'],
    ];
    turns.forEach(([event, position, id], index) => {
      insertOutbound(dir, {
        id,
        seq: index + 1,
        timestamp: `2026-07-30T01:${String(index).padStart(2, '0')}:00.000Z`,
        kind: 'chat',
        inReplyTo: `user-${id}`,
        content: {
          type: 'learning_turn',
          text: `Lesson ${id}`,
          learning_turn: {
            state_update: {
              event,
              ...(position ? { main_path_position: position } : {}),
              ...(event === 'enter_detour' ? { detour_question: 'Why?' } : {}),
              delivery: { kind: 'teaching', summary: `Summary ${id}`, goal_ids: [] },
            },
          },
        },
      });
    });
    const detail = queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(detail?.sections.map((section) => [section.id, section.pathEntryId])).toEqual([
      ['before-any-position', null],
      ['explicit-first', 'm1'],
      ['inherits-first', 'm1'],
      ['advance', 'm2'],
      ['inherits-advance', 'm2'],
      ['detour-open', 'm2'],
      ['detour-teaching', 'm2'],
      ['detour-return', 'm2'],
      ['unknown-id', 'm2'],
      ['explicit-wins', 'm1'],
      ['detour-two', 'm1'],
      ['moves-inside-detour', 'm2'],
      ['restores-pre-detour', 'm1'],
    ]);
    expect(detail?.sections.find((section) => section.id === 'inherits-advance')?.pathEntryLabel).toBe(
      'Feedback loops',
    );
  });

  it('shows a stored summary without its leading internal message reference', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    const turn = (id: string, seq: number, summary: string) =>
      insertOutbound(dir, {
        id,
        seq,
        timestamp: `2026-07-30T01:0${seq}:00.000Z`,
        kind: 'chat',
        inReplyTo: `user-${id}`,
        content: {
          type: 'learning_turn',
          text: 'Visible lesson text.',
          learning_turn: {
            state_update: {
              event: 'teaching_delivered',
              expected_episode_version: 0,
              delivery: { kind: 'teaching', summary, goal_ids: ['o1'] },
            },
          },
        },
      });
    turn('t1', 1, 'message206继续m4，Compared two chart types.');
    turn('t2', 2, '回应message49，Explained the axis.');
    turn('t3', 3, 'Explained message passing.');
    const detail = queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(detail?.sections.map((section) => section.summary)).toEqual([
      'Compared two chart types.',
      'Explained the axis.',
      'Explained message passing.',
    ]);
  });

  it('also cleans the leading reference when the summary falls back to the visible reply text', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    insertOutbound(dir, {
      id: 'no-delivery',
      seq: 1,
      timestamp: '2026-07-30T01:01:00.000Z',
      kind: 'chat',
      inReplyTo: 'user-1',
      content: {
        type: 'learning_turn',
        text: '回应message49，Explained the axis.',
        learning_turn: { state_update: { event: 'teaching_delivered', expected_episode_version: 0 } },
      },
    });
    insertOutbound(dir, {
      id: 'full-width',
      seq: 2,
      timestamp: '2026-07-30T01:02:00.000Z',
      kind: 'chat',
      inReplyTo: 'user-2',
      content: {
        type: 'learning_turn',
        text: 'message２０６继续ｍ４，Compared two chart types.',
        learning_turn: { state_update: { event: 'teaching_delivered', expected_episode_version: 0 } },
      },
    });
    const detail = queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(detail?.sections.map((section) => section.summary)).toEqual([
      'Explained the axis.',
      'Compared two chart types.',
    ]);
  });

  it('includes only manually confirmed lessons from ambiguous historical visible replies', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    insertInbound(dir, 'user-lesson', '2026-07-30T01:00:00.000Z', 'How did this map change the argument?');
    insertOutbound(dir, {
      id: 'historical-lesson',
      seq: 2,
      timestamp: '2026-07-30T01:00:01.000Z',
      kind: 'chat',
      inReplyTo: 'user-lesson',
      content: { text: 'The map turns a route description into evidence about terrain and political control.' },
    });
    insertOutbound(dir, {
      id: 'historical-status',
      seq: 3,
      timestamp: '2026-07-30T01:01:00.000Z',
      kind: 'chat',
      inReplyTo: 'user-status',
      content: { text: 'The course is still active.' },
    });
    const annotate = getDb().prepare(
      `INSERT INTO learning_history_annotations
         (visible_message_out_id, course_key, session_id, in_reply_to,
          classification, reason, provenance, created_at)
       VALUES (?, 'course_runtime', 's1', ?, ?, 'manually reviewed',
               'manual_reconciliation', '2026-08-01T00:00:00.000Z')`,
    );
    annotate.run('historical-lesson', 'user-lesson', 'lesson');
    annotate.run('historical-status', 'user-status', 'non_lesson');

    const detail = queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(detail?.sections).toEqual([
      expect.objectContaining({
        id: 'historical-lesson',
        sourceMessageId: 'user-lesson',
        deliveryKind: 'historical_visible',
      }),
    ]);
    expect(detail?.sections[0].summary).toContain('terrain and political control');

    const section = queryCourseSectionDetail('course_runtime', 'historical-lesson', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(section?.conversation.map((message) => message.id)).toEqual(['user-lesson', 'historical-lesson']);
  });

  it('loads only explicitly linked visible conversation and omits synthetic navigation', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    insertInbound(dir, 'user-1', '2026-07-30T01:00:00.000Z', 'Teach me about feedback.');
    insertOutbound(dir, {
      id: 'reply-1',
      seq: 3,
      timestamp: '2026-07-30T01:01:00.000Z',
      kind: 'chat',
      inReplyTo: 'user-1',
      content: { text: 'A reinforcing loop amplifies its initial change.' },
    });
    insertOutbound(dir, {
      id: 'lesson-1',
      seq: 5,
      timestamp: '2026-07-30T01:01:01.000Z',
      kind: 'learning_command',
      inReplyTo: 'user-1',
      content: teachingCommand('Explained a reinforcing feedback loop.', 'm2'),
    });
    insertOutbound(dir, {
      id: 'unrelated',
      seq: 7,
      timestamp: '2026-07-30T01:02:00.000Z',
      kind: 'chat',
      inReplyTo: 'someone-else',
      content: { text: 'Unrelated operation.' },
    });
    insertTeachingTransition(1, '2026-07-30T01:01:02.000Z');

    const result = queryCourseSectionDetail('course_runtime', 'lesson-1', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(result?.conversation).toEqual([
      expect.objectContaining({ role: 'learner', text: 'Teach me about feedback.' }),
      expect.objectContaining({ role: 'tutor', text: 'A reinforcing loop amplifies its initial change.' }),
    ]);
    expect(result?.section).toMatchObject({ conversationTurnCount: 2, assessmentStatus: 'not_recorded' });
    expect(JSON.stringify(result)).not.toContain('Unrelated operation');
    expect(queryCourseSectionDetail('course_runtime', 'missing', { db: getDb(), groups, loadAdapter })).toBeNull();
  });

  it('returns the figures published during the same turn, before the tutor text, and no others', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    const widget = (
      id: string,
      seq: number,
      timestamp: string,
      content: unknown = { widget_id: id, title: `Figure ${id}` },
    ) => insertOutbound(dir, { id, seq, timestamp, kind: 'widget_attachment', content });
    insertInbound(dir, 'nav-1', '2026-07-30T01:00:00.000Z', 'Next lesson', true);
    widget('widget_turn_one', 1, '2026-07-30T01:02:00.000Z');
    insertOutbound(dir, {
      id: 'reply-1',
      seq: 2,
      timestamp: '2026-07-30T01:02:10.000Z',
      kind: 'chat',
      inReplyTo: 'nav-1',
      content: { text: 'First lesson text.' },
    });
    insertInbound(dir, 'nav-2', '2026-07-30T01:05:00.000Z', 'Next lesson', true, 4);
    widget('widget_turn_two_a', 3, '2026-07-30T01:07:00.000Z');
    widget('widget_turn_two_b', 4, '2026-07-30T01:07:05.000Z', { widget_id: 'widget_turn_two_b' });
    widget('widget_unreadable', 5, '2026-07-30T01:07:06.000Z', 'not json');
    insertOutbound(dir, {
      id: 'reply-2',
      seq: 6,
      timestamp: '2026-07-30T01:07:10.000Z',
      kind: 'chat',
      inReplyTo: 'nav-2',
      content: { text: 'Second lesson text.' },
    });
    insertOutbound(dir, {
      id: 'lesson-2',
      seq: 7,
      timestamp: '2026-07-30T01:07:11.000Z',
      kind: 'learning_command',
      inReplyTo: 'nav-2',
      content: teachingCommand('Second lesson.', 'm2'),
    });
    widget('widget_later', 8, '2026-07-30T01:09:00.000Z');

    const result = queryCourseSectionDetail('course_runtime', 'lesson-2', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(result?.conversation).toEqual([
      expect.objectContaining({
        role: 'tutor',
        text: 'Second lesson text.',
        figures: [
          { widgetId: 'widget_turn_two_a', title: 'Figure widget_turn_two_a' },
          { widgetId: 'widget_turn_two_b', title: '' },
        ],
      }),
    ]);
  });

  it('still projects a section when the persisted command omits expected_episode_version', () => {
    insertRuntimeCourse();
    insertFrontier();
    const dir = insertSession('s1', '2026-08-01T00:00:00.000Z');
    insertInbound(dir, 'user-1', '2026-08-01T01:00:00.000Z', 'Please explain feedback loops.');
    insertOutbound(dir, {
      id: 'reply-1',
      seq: 1,
      timestamp: '2026-08-01T01:00:30.000Z',
      kind: 'chat',
      inReplyTo: 'user-1',
      content: { text: 'A reinforcing loop amplifies its initial change.' },
    });
    insertOutbound(dir, {
      id: 'lesson-no-version',
      seq: 2,
      timestamp: '2026-08-01T01:01:00.000Z',
      kind: 'learning_command',
      inReplyTo: 'user-1',
      content: {
        type: 'update_learning_state',
        update: {
          event: 'teaching_delivered',
          main_path_position: 'm1',
          related_concepts: ['feedback'],
          delivery: { kind: 'worked_example', summary: 'Explained reinforcing feedback.', goal_ids: ['o1'] },
        },
      },
    });
    const detail = queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(detail?.sections.map((section) => [section.id, section.ordinal, section.summary])).toEqual([
      ['lesson-no-version', 1, 'Explained reinforcing feedback.'],
    ]);
  });

  it('isolates an unreadable session journal instead of blanking readable sections', () => {
    insertRuntimeCourse();
    const readable = insertSession('s1', '2026-07-30T00:00:00.000Z');
    getDb()
      .prepare(
        `INSERT INTO sessions
           (id, agent_group_id, logical_channel_id, status, container_status, created_at)
         VALUES ('s-missing', 'course_runtime', 'course_runtime', 'closed', 'stopped', ?)`,
      )
      .run('2026-07-31T00:00:00.000Z');
    insertOutbound(readable, {
      id: 'reply-1',
      seq: 2,
      timestamp: '2026-07-30T01:00:00.000Z',
      kind: 'chat',
      inReplyTo: 'user-1',
      content: { text: 'This lesson remains readable.' },
    });
    insertOutbound(readable, {
      id: 'lesson-1',
      seq: 3,
      timestamp: '2026-07-30T01:01:00.000Z',
      kind: 'learning_command',
      inReplyTo: 'user-1',
      content: teachingCommand('Readable lesson.', 'm1'),
    });

    const detail = queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(detail?.sections.map((section) => section.id)).toEqual(['lesson-1']);
    expect(detail?.readErrors).toEqual([expect.objectContaining({ source: 'session:s-missing:outbound.db' })]);
  });
});

describe('course study time', () => {
  function chat(dir: string, side: 'in' | 'out', seq: number, atMs: number, synthetic = false): void {
    const content = synthetic ? { type: 'learning_navigation', text: 'next' } : { text: 'hello' };
    const timestamp = new Date(atMs).toISOString();
    if (side === 'in') {
      const db = new Database(path.join(dir, 'inbound.db'));
      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, ?, 'chat-sdk', ?, 'completed', ?)`,
      ).run(`in-${seq}`, seq, timestamp, JSON.stringify(content));
      db.close();
    } else {
      insertOutbound(dir, { id: `out-${seq}`, seq, timestamp, kind: 'chat', content });
    }
  }
  const options = () => ({
    db: getDb(),
    groups,
    loadAdapter,
    sessionDirFor: (groupId: string, sessionId: string) => path.join(TEST_ROOT, groupId, sessionId),
    nowMs: NOW,
  });
  const MIN = 60_000;

  it('adds up gaps of ten minutes or less across both sides and all sessions, skipping breaks and system messages', () => {
    insertRuntimeCourse();
    const first = insertSession('s1', '2026-07-30T00:00:00.000Z');
    const second = insertSession('s2', '2026-07-30T00:00:00.000Z');
    const t0 = NOW - 2 * 86_400_000;
    chat(first, 'in', 1, t0);
    chat(first, 'out', 2, t0 + 3 * MIN);
    chat(first, 'in', 3, t0 + 3 * MIN + 30_000, true);
    chat(second, 'in', 4, t0 + 8 * MIN);
    chat(second, 'out', 5, t0 + 30 * MIN);
    chat(second, 'in', 6, t0 + 34 * MIN);
    chat(first, 'in', 7, NOW - 9 * 86_400_000);
    chat(first, 'out', 8, NOW - 9 * 86_400_000 + 2 * MIN);

    const detail = queryCourseDetail('course_runtime', options());
    expect(detail?.studyTime.last7dMinutes).toBeCloseTo(12, 5);
    const list = queryCourseList(options());
    expect(list.courses.find((c) => c.courseKey === 'course_runtime')?.studyTime.last7dMinutes).toBeCloseTo(12, 5);
  });

  it('reports zero when messages exist but none fall in the last 7 days, and null when there are none at all', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    expect(queryCourseDetail('course_runtime', options())?.studyTime.last7dMinutes).toBeNull();
    chat(dir, 'in', 1, NOW - 20 * 86_400_000);
    chat(dir, 'out', 2, NOW - 20 * 86_400_000 + MIN);
    expect(queryCourseDetail('course_runtime', options())?.studyTime.last7dMinutes).toBe(0);
  });
});

describe('course usage', () => {
  it('aggregates tokens, cache, and cost across every course session while excluding other sessions', () => {
    insertRuntimeCourse();
    insertSession('s1', '2026-07-30T00:00:00.000Z');
    insertSession('s2', '2026-07-31T00:00:00.000Z');
    const db = getDb();
    const insert = db.prepare(
      `INSERT INTO usage_turns
         (usage_uuid, created_at, agent_group_id, session_id, provider, model_id,
          tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
          cost_usd, cost_estimated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run('u1', '2026-07-31T10:00:00.000Z', 'course_runtime', 's1', 'claude', 'opus', 100, 20, 50, 5, 0.4, 0);
    insert.run('u2', '2026-07-20T10:00:00.000Z', 'course_runtime', 's2', 'codex', 'gpt-5', 200, 30, 80, null, 0.6, 1);
    insert.run('other', '2026-07-31T10:00:00.000Z', 'general', 'other-session', 'claude', 'opus', 999, 999, 0, 0, 9, 0);

    const detail = queryCourseDetail('course_runtime', {
      db,
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(detail?.usage.allTime).toMatchObject({
      tokensIn: 300,
      tokensOut: 50,
      cacheReadTokens: 130,
      cacheWriteTokens: 5,
      cacheReadKnownTurns: 2,
      cacheWriteKnownTurns: 1,
      costUsd: 1,
      costKnown: true,
      estimatedCostUsd: 0.6,
      turnCount: 2,
      hasPreCutoverTurns: true,
    });
    expect(detail?.usage.last7d).toMatchObject({
      tokensIn: 100,
      tokensOut: 20,
      turnCount: 1,
      hasPreCutoverTurns: true,
    });
    expect(detail?.usage.byProviderModel.map((row) => row.provider)).toEqual(['codex', 'claude']);
    expect(detail?.usage.byProviderModel.every((row) => row.hasPreCutoverTurns)).toBe(true);

    const list = queryCourseList({ db, groups, loadAdapter, nowMs: NOW });
    expect(list.usageAccountingCutoverAt).toBe(USAGE_ACCOUNTING_CUTOVER_AT);
    expect(list.courses[0]?.usage.allTime).toMatchObject({ tokensIn: 300, hasPreCutoverTurns: true });
    expect(detail?.usageAccountingCutoverAt).toBe(USAGE_ACCOUNTING_CUTOVER_AT);
  });
});

describe('buildLearningGraph', () => {
  function bare(id: string, navigationEvent: string | null): Omit<LearnedSectionSummary, 'lane'> {
    return {
      id,
      ordinal: 0,
      sessionId: 's1',
      sourceMessageId: null,
      createdAt: '2026-08-01T00:00:00.000Z',
      summary: id,
      deliveryKind: 'teaching',
      navigationEvent,
      goalIds: [],
      relatedConcepts: [],
      pathEntryId: null,
      pathEntryLabel: null,
      branchLabel: null,
      conversationTurnCount: null,
      assessmentStatus: 'not_recorded',
    };
  }

  it('names every section of a detour by the question it was entered with, and the main path by none', () => {
    const entered = { ...bare('b1', 'enter_detour'), branchLabel: 'Why the coast?' };
    const graph = buildLearningGraph([
      bare('t1', 'teaching_delivered'),
      entered,
      bare('b2', 'teaching_delivered'),
      bare('b3', 'teaching_delivered'),
      bare('t2', 'return_to_main'),
      bare('t3', 'teaching_delivered'),
    ]);
    expect(graph.sections.map((section) => [section.id, section.lane, section.branchLabel])).toEqual([
      ['t1', 0, null],
      ['b1', 1, 'Why the coast?'],
      ['b2', 1, 'Why the coast?'],
      ['b3', 1, 'Why the coast?'],
      ['t2', 0, null],
      ['t3', 0, null],
    ]);
  });

  it('gives a nested detour its own question and restores the outer one on return', () => {
    const outer = { ...bare('o1', 'enter_detour'), branchLabel: 'Outer question' };
    const inner = { ...bare('i1', 'enter_detour'), branchLabel: 'Inner question' };
    const noQuestion = bare('i2', 'enter_detour');
    const graph = buildLearningGraph([
      outer,
      bare('o2', 'teaching_delivered'),
      inner,
      bare('i1b', 'teaching_delivered'),
      bare('o3', 'return_to_main'),
      bare('o4', 'teaching_delivered'),
      noQuestion,
      bare('t1', 'advance_main_path'),
      bare('t2', 'teaching_delivered'),
    ]);
    expect(graph.sections.map((section) => [section.id, section.lane, section.branchLabel])).toEqual([
      ['o1', 1, 'Outer question'],
      ['o2', 1, 'Outer question'],
      ['i1', 2, 'Inner question'],
      ['i1b', 2, 'Inner question'],
      ['o3', 1, 'Outer question'],
      ['o4', 1, 'Outer question'],
      ['i2', 2, null],
      ['t1', 0, null],
      ['t2', 0, null],
    ]);
  });

  it('does not carry a closed detour question into a later detour or the main path', () => {
    const first = { ...bare('a1', 'enter_detour'), branchLabel: 'First' };
    const second = { ...bare('b1', 'enter_detour'), branchLabel: 'Second' };
    const graph = buildLearningGraph([
      first,
      bare('a2', 'return_to_main'),
      bare('t1', 'teaching_delivered'),
      second,
      bare('b2', 'teaching_delivered'),
    ]);
    expect(graph.sections.map((section) => [section.id, section.branchLabel])).toEqual([
      ['a1', 'First'],
      ['a2', null],
      ['t1', null],
      ['b1', 'Second'],
      ['b2', 'Second'],
    ]);
  });

  it('keeps the trunk chain out of a closed detour and draws the dotted return', () => {
    const graph = buildLearningGraph([
      bare('t1', 'teaching_delivered'),
      bare('b1', 'enter_detour'),
      bare('b2', 'teaching_delivered'),
      bare('t2', 'return_to_main'),
      bare('t3', 'teaching_delivered'),
    ]);
    expect(graph.sections.map((section) => [section.id, section.lane])).toEqual([
      ['t1', 0],
      ['b1', 1],
      ['b2', 1],
      ['t2', 0],
      ['t3', 0],
    ]);
    expect(graph.edges).toEqual([
      { id: 'detour:t1:b1', source: 't1', target: 'b1', kind: 'detour' },
      { id: 'detour:b1:b2', source: 'b1', target: 'b2', kind: 'detour' },
      { id: 'main:t1:t2', source: 't1', target: 't2', kind: 'main' },
      { id: 'return:b2:t2', source: 'b2', target: 't2', kind: 'return' },
      { id: 'main:t2:t3', source: 't2', target: 't3', kind: 'main' },
    ]);
  });

  it('treats advance_main_path as an implicit return when a detour never closed', () => {
    const graph = buildLearningGraph([
      bare('t1', 'teaching_delivered'),
      bare('b1', 'enter_detour'),
      bare('b2', 'teaching_delivered'),
      bare('t2', 'advance_main_path'),
      bare('t3', 'teaching_delivered'),
    ]);
    expect(graph.sections.map((section) => [section.id, section.lane])).toEqual([
      ['t1', 0],
      ['b1', 1],
      ['b2', 1],
      ['t2', 0],
      ['t3', 0],
    ]);
    expect(graph.edges).toContainEqual({ id: 'main:t1:t2', source: 't1', target: 't2', kind: 'main' });
    expect(graph.edges).toContainEqual({ id: 'return:b2:t2', source: 'b2', target: 't2', kind: 'return' });
  });

  it('supports nested detours and an unbalanced return at depth zero', () => {
    const graph = buildLearningGraph([
      bare('t0', 'return_to_main'),
      bare('b1', 'enter_detour'),
      bare('b2', 'enter_detour'),
      bare('b3', 'return_to_main'),
      bare('t1', 'return_to_main'),
    ]);
    expect(graph.sections.map((section) => [section.id, section.lane])).toEqual([
      ['t0', 0],
      ['b1', 1],
      ['b2', 2],
      ['b3', 1],
      ['t1', 0],
    ]);
    expect(graph.edges).toContainEqual({ id: 'detour:b1:b2', source: 'b1', target: 'b2', kind: 'detour' });
    expect(graph.edges).toContainEqual({ id: 'detour:b1:b3', source: 'b1', target: 'b3', kind: 'detour' });
    expect(graph.edges).toContainEqual({ id: 'return:b2:b3', source: 'b2', target: 'b3', kind: 'return' });
    expect(graph.edges).toContainEqual({ id: 'main:t0:t1', source: 't0', target: 't1', kind: 'main' });
  });

  it('degrades an event-free journal to a single trunk chain', () => {
    const graph = buildLearningGraph([bare('h1', null), bare('h2', null), bare('h3', null)]);
    expect(graph.sections.every((section) => section.lane === 0)).toBe(true);
    expect(graph.edges.map((edge) => edge.kind)).toEqual(['main', 'main']);
  });

  it('leaves an open detour dangling without a return edge when the course ends inside it', () => {
    const graph = buildLearningGraph([
      bare('t1', 'teaching_delivered'),
      bare('b1', 'enter_detour'),
      bare('b2', 'teaching_delivered'),
    ]);
    expect(graph.sections.map((section) => section.lane)).toEqual([0, 1, 1]);
    expect(graph.edges.some((edge) => edge.kind === 'return')).toBe(false);
  });
});

describe('delivery of replies behind sections', () => {
  const MARKER = 'suppressed:stale-runtime-learning';

  function receipt(dir: string, id: string, status: string, platformMessageId: string | null): void {
    const db = new Database(path.join(dir, 'inbound.db'));
    db.prepare(
      `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at)
       VALUES (?, ?, ?, '2026-07-30T01:00:00.000Z')`,
    ).run(id, platformMessageId, status);
    db.close();
  }

  function turnRow(dir: string, id: string, seq: number, source: string, event: string, position?: string): void {
    insertOutbound(dir, {
      id,
      seq,
      timestamp: `2026-07-30T01:${String(seq).padStart(2, '0')}:00.000Z`,
      kind: 'chat',
      inReplyTo: source,
      content: {
        type: 'learning_turn',
        text: `Lesson ${id}`,
        learning_turn: {
          state_update: {
            event,
            ...(position ? { main_path_position: position } : {}),
            delivery: { kind: 'teaching', summary: `Summary ${id}`, goal_ids: [] },
          },
        },
      },
    });
  }

  function legacyPair(dir: string, id: string, seq: number, source: string, event: string, position?: string): void {
    insertOutbound(dir, {
      id: `${id}-cmd`,
      seq,
      timestamp: `2026-07-30T01:${String(seq).padStart(2, '0')}:00.000Z`,
      kind: 'learning_command',
      inReplyTo: source,
      content: {
        type: 'update_learning_state',
        update: {
          event,
          ...(position ? { main_path_position: position } : {}),
          delivery: { kind: 'teaching', summary: `Summary ${id}`, goal_ids: [] },
        },
      },
    });
    insertOutbound(dir, {
      id,
      seq: seq + 1,
      timestamp: `2026-07-30T01:${String(seq + 1).padStart(2, '0')}:00.000Z`,
      kind: 'chat',
      inReplyTo: source,
      content: { text: `Reply ${id}` },
    });
  }

  const read = () =>
    queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    })!;

  it('leaves a suppressed reply out of the sections, another section’s conversation and its turn count', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    insertInbound(dir, 'u1', '2026-07-30T00:59:00.000Z', 'Explain loops', false, 2);
    legacyPair(dir, 'superseded', 10, 'u1', 'teaching_delivered', 'm1');
    turnRow(dir, 'kept', 20, 'u1', 'teaching_delivered', 'm1');
    receipt(dir, 'superseded-cmd', 'delivered', null);
    receipt(dir, 'superseded', 'delivered', MARKER);
    receipt(dir, 'kept', 'delivered', 'tg-1');

    const detail = read();
    expect(detail.sections.map((section) => section.id)).toEqual(['kept']);
    expect(detail.sections[0].conversationTurnCount).toBe(2);
    expect(detail.learnedSectionCount).toBe(1);
    const section = queryCourseSectionDetail('course_runtime', 'kept', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    })!;
    expect(section.conversation.map((message) => message.id)).toEqual(['u1', 'kept']);
  });

  it('does not make a section of a reply whose delivery was cancelled or is still retrying', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    insertInbound(dir, 'u1', '2026-07-30T00:59:00.000Z', 'Q1', false, 2);
    turnRow(dir, 'cancelled', 10, 'u1', 'teaching_delivered', 'm1');
    turnRow(dir, 'retrying', 11, 'u1b', 'teaching_delivered', 'm1');
    turnRow(dir, 'delivered', 12, 'u1c', 'teaching_delivered', 'm1');
    receipt(dir, 'cancelled', 'cancelled', null);
    receipt(dir, 'retrying', 'retrying', null);
    receipt(dir, 'delivered', 'delivered', 'tg-2');
    expect(read().sections.map((section) => section.id)).toEqual(['delivered']);
  });

  it('keeps sections whose receipt has no platform id, and a session that predates receipts', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    turnRow(dir, 'no-id', 10, 'u1', 'teaching_delivered', 'm1');
    receipt(dir, 'no-id', 'delivered', null);
    turnRow(dir, 'old-no-receipt', 5, 'u0', 'teaching_delivered', 'm1');
    const old = insertSession('s0', '2026-07-01T00:00:00.000Z');
    turnRow(old, 'legacy-only', 1, 'u1', 'teaching_delivered', 'm1');
    expect(
      read()
        .sections.map((section) => section.id)
        .sort(),
    ).toEqual(['legacy-only', 'no-id', 'old-no-receipt']);
  });

  it('holds back a reply that is still being sent and shows it once delivered', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    turnRow(dir, 'first', 10, 'u1', 'teaching_delivered', 'm1');
    receipt(dir, 'first', 'delivered', 'tg-1');
    turnRow(dir, 'in-flight', 20, 'u2', 'teaching_delivered', 'm1');
    expect(read().sections.map((section) => section.id)).toEqual(['first']);
    receipt(dir, 'in-flight', 'delivered', 'tg-2');
    expect(read().sections.map((section) => section.id)).toEqual(['first', 'in-flight']);

    const fresh = insertSession('s2', '2026-07-31T00:00:00.000Z');
    insertOutbound(fresh, {
      id: 'just-written',
      seq: 1,
      timestamp: '2026-08-01T11:59:00.000Z',
      kind: 'chat',
      inReplyTo: 'u9',
      content: {
        type: 'learning_turn',
        text: 'Fresh',
        learning_turn: { state_update: { event: 'teaching_delivered', delivery: { summary: 'Fresh', kind: 'x' } } },
      },
    });
    expect(read().sections.map((section) => section.id)).toEqual(['first', 'in-flight']);
  });

  it('replays a suppressed turn whose command ran, but not one whose command was rejected', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    turnRow(dir, 'a', 1, 'u1', 'teaching_delivered', 'm1');
    receipt(dir, 'a', 'delivered', 'tg-1');
    legacyPair(dir, 'ran', 10, 'u2', 'advance_main_path', 'm2');
    receipt(dir, 'ran-cmd', 'delivered', null);
    receipt(dir, 'ran', 'delivered', MARKER);
    turnRow(dir, 'b', 20, 'u3', 'teaching_delivered');
    receipt(dir, 'b', 'delivered', 'tg-3');
    legacyPair(dir, 'rejected', 30, 'u4', 'advance_main_path', 'm1');
    receipt(dir, 'rejected-cmd', 'cancelled', null);
    receipt(dir, 'rejected', 'delivered', MARKER);
    turnRow(dir, 'c', 40, 'u5', 'teaching_delivered');
    receipt(dir, 'c', 'delivered', 'tg-5');

    const sections = read().sections;
    expect(sections.map((section) => [section.id, section.ordinal, section.pathEntryId])).toEqual([
      ['a', 1, 'm1'],
      ['b', 2, 'm2'],
      ['c', 3, 'm2'],
    ]);
  });

  it('does not count a suppressed reply as study time', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    insertInbound(dir, 'u1', '2026-08-01T11:00:00.000Z', 'Hello', false, 2);
    insertOutbound(dir, {
      id: 'r1',
      seq: 1,
      timestamp: '2026-08-01T11:05:00.000Z',
      kind: 'chat',
      inReplyTo: 'u1',
      content: { text: 'Superseded reply' },
    });
    receipt(dir, 'r1', 'delivered', 'tg-1');
    expect(read().studyTime.last7dMinutes).toBe(5);
    new Database(path.join(dir, 'inbound.db'))
      .prepare('UPDATE delivered SET platform_message_id = ? WHERE message_out_id = ?')
      .run(MARKER, 'r1');
    expect(read().studyTime.last7dMinutes).toBe(0);
  });
});

describe('uncertain deliveries and scheduling', () => {
  function receiptRow(
    dir: string,
    id: string,
    status: string,
    opts: { platform?: string | null; attempts?: number; parts?: boolean } = {},
  ): void {
    const db = new Database(path.join(dir, 'inbound.db'));
    db.prepare(
      `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at, attempts)
       VALUES (?, ?, ?, '2026-07-30T01:00:00.000Z', ?)`,
    ).run(id, opts.platform ?? null, status, opts.attempts ?? 0);
    if (opts.parts) {
      db.prepare(
        `INSERT INTO delivery_parts (message_out_id, part_key, platform_message_id, sent_at)
         VALUES (?, 'p1', 'tg-part', '2026-07-30T01:00:00.000Z')`,
      ).run(id);
    }
    db.close();
  }

  function lesson(dir: string, id: string, seq: number, event = 'teaching_delivered', deliverAfter?: string): void {
    insertOutbound(dir, {
      id,
      seq,
      timestamp: `2026-07-30T01:${String(seq).padStart(2, '0')}:00.000Z`,
      kind: 'chat',
      inReplyTo: `src-${id}`,
      content: {
        type: 'learning_turn',
        text: `Lesson ${id}`,
        learning_turn: { state_update: { event, delivery: { kind: 'teaching', summary: `S ${id}`, goal_ids: [] } } },
      },
    });
    if (deliverAfter) {
      const db = new Database(path.join(dir, 'outbound.db'));
      db.prepare('UPDATE messages_out SET deliver_after = ? WHERE id = ?').run(deliverAfter, id);
      db.close();
    }
  }

  const read = () =>
    queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    })!;

  it('keeps text the learner may have seen and drops only what was provably never sent', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    const cases: Array<[string, string, Parameters<typeof receiptRow>[3]]> = [
      ['cancelled-with-part', 'cancelled', { parts: true, attempts: 1 }],
      ['cancelled-with-platform-id', 'cancelled', { platform: 'tg-9' }],
      ['cancelled-after-attempts', 'failed', { attempts: 3 }],
      ['blocked-unknown', 'blocked', { attempts: 1 }],
      ['operator-cancelled-blocked', 'cancelled', { attempts: 1 }],
      ['never-sent-cancelled', 'cancelled', {}],
      ['never-sent-failed', 'failed', {}],
      ['retrying-no-trace', 'retrying', { attempts: 2 }],
      ['retrying-with-part', 'retrying', { attempts: 2, parts: true }],
    ];
    cases.forEach(([id, status, opts], index) => {
      lesson(dir, id, index + 1);
      receiptRow(dir, id, status, opts);
    });
    expect(
      read()
        .sections.map((section) => section.id)
        .sort(),
    ).toEqual(
      [
        'blocked-unknown',
        'cancelled-after-attempts',
        'cancelled-with-part',
        'cancelled-with-platform-id',
        'operator-cancelled-blocked',
        'retrying-with-part',
      ].sort(),
    );
  });

  it('treats a receipt-less row scheduled for later as pending even after later rows were delivered', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    lesson(dir, 'scheduled', 1, 'teaching_delivered', '2026-08-01T13:00:00.000Z');
    lesson(dir, 'due', 2, 'teaching_delivered', '2026-07-30T01:00:00.000Z');
    lesson(dir, 'later', 3);
    receiptRow(dir, 'later', 'delivered', { platform: 'tg-1' });
    expect(read().sections.map((section) => section.id)).toEqual(['due', 'later']);
  });
});

describe('navigation of replies the learner did not see', () => {
  const MARKER = 'suppressed:stale-runtime-learning';

  function row(dir: string, id: string, seq: number, kind: 'turn' | 'silent', event: string, position?: string) {
    const update = {
      event,
      ...(position ? { main_path_position: position } : {}),
      ...(event === 'enter_detour' ? { detour_question: 'Why?' } : {}),
      delivery: { kind: 'teaching', summary: `Summary ${id}`, goal_ids: [] },
    };
    const at = `2026-07-30T01:${String(seq).padStart(2, '0')}:00.000Z`;
    if (kind === 'turn') {
      insertOutbound(dir, {
        id,
        seq,
        timestamp: at,
        kind: 'chat',
        inReplyTo: `src-${id}`,
        content: { type: 'learning_turn', text: `Lesson ${id}`, learning_turn: { state_update: update } },
      });
      return;
    }
    insertOutbound(dir, {
      id: `${id}-cmd`,
      seq,
      timestamp: at,
      kind: 'learning_command',
      inReplyTo: `src-${id}`,
      content: { type: 'update_learning_state', update },
    });
    insertOutbound(dir, {
      id,
      seq: seq + 1,
      timestamp: at,
      kind: 'chat',
      inReplyTo: `src-${id}`,
      content: { text: `Reply ${id}` },
    });
    const db = new Database(path.join(dir, 'inbound.db'));
    const put = db.prepare(
      `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at)
       VALUES (?, ?, 'delivered', '2026-07-30T01:00:00.000Z')`,
    );
    put.run(`${id}-cmd`, null);
    put.run(id, MARKER);
    db.close();
  }

  function markDelivered(dir: string, ids: string[]): void {
    const db = new Database(path.join(dir, 'inbound.db'));
    for (const id of ids) {
      db.prepare(
        `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at)
         VALUES (?, 'tg', 'delivered', '2026-07-30T01:00:00.000Z')`,
      ).run(id);
    }
    db.close();
  }

  const read = () =>
    queryCourseDetail('course_runtime', {
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    })!;

  it('puts the next visible lesson on the detour lane after a silent enter_detour', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    row(dir, 'main-1', 1, 'turn', 'teaching_delivered', 'm1');
    row(dir, 'hidden-enter', 10, 'silent', 'enter_detour');
    row(dir, 'inside', 20, 'turn', 'teaching_delivered');
    markDelivered(dir, ['main-1', 'inside']);
    const detail = read();
    expect(detail.sections.map((s) => [s.id, s.lane, s.ordinal])).toEqual([
      ['main-1', 0, 1],
      ['inside', 1, 2],
    ]);
    expect(detail.edges.map((edge) => [edge.source, edge.target, edge.kind])).toEqual([['main-1', 'inside', 'detour']]);
  });

  it('counts only visible sections in the course list when a command ran for an unseen reply', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    row(dir, 'seen', 1, 'turn', 'teaching_delivered', 'm1');
    row(dir, 'hidden', 10, 'silent', 'enter_detour');
    markDelivered(dir, ['seen']);
    const list = queryCourseList({
      db: getDb(),
      groups,
      loadAdapter,
      sessionDirFor: (groupId, sessionId) => path.join(TEST_ROOT, groupId, sessionId),
      nowMs: NOW,
    });
    expect(list.courses.find((course) => course.courseKey === 'course_runtime')?.learnedSectionCount).toBe(1);
    expect(read().learnedSectionCount).toBe(1);
  });

  it('closes the detour arc from its last visible lesson when a silent return rejoins the trunk', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    row(dir, 'main-1', 1, 'turn', 'teaching_delivered', 'm1');
    row(dir, 'enter', 10, 'turn', 'enter_detour');
    row(dir, 'inside', 20, 'turn', 'teaching_delivered');
    row(dir, 'hidden-return', 30, 'silent', 'return_to_main');
    row(dir, 'main-2', 40, 'turn', 'teaching_delivered');
    markDelivered(dir, ['main-1', 'enter', 'inside', 'main-2']);
    const detail = read();
    const ids = new Set(detail.sections.map((section) => section.id));
    expect(detail.sections.map((s) => [s.id, s.lane])).toEqual([
      ['main-1', 0],
      ['enter', 1],
      ['inside', 1],
      ['main-2', 0],
    ]);
    expect(detail.edges.map((edge) => [edge.source, edge.target, edge.kind])).toEqual([
      ['main-1', 'enter', 'detour'],
      ['enter', 'inside', 'detour'],
      ['main-1', 'main-2', 'main'],
      ['inside', 'main-2', 'return'],
    ]);
    for (const edge of detail.edges) {
      expect(ids.has(edge.source) && ids.has(edge.target)).toBe(true);
    }
  });

  it('is back on the main lane after a silent return_to_main or advance_main_path', () => {
    insertRuntimeCourse();
    const dir = insertSession('s1', '2026-07-30T00:00:00.000Z');
    row(dir, 'enter', 1, 'turn', 'enter_detour', 'm1');
    row(dir, 'hidden-return', 10, 'silent', 'return_to_main');
    row(dir, 'after-return', 20, 'turn', 'teaching_delivered');
    row(dir, 'enter-2', 30, 'turn', 'enter_detour');
    row(dir, 'hidden-advance', 40, 'silent', 'advance_main_path', 'm2');
    row(dir, 'after-advance', 50, 'turn', 'teaching_delivered');
    markDelivered(dir, ['enter', 'after-return', 'enter-2', 'after-advance']);
    expect(read().sections.map((s) => [s.id, s.lane])).toEqual([
      ['enter', 1],
      ['after-return', 0],
      ['enter-2', 1],
      ['after-advance', 0],
    ]);
  });
});
