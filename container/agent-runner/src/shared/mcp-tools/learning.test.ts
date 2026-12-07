import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { setCurrentTurn } from '../../core/db/current-turn.js';
import { writeMessageOut } from '../../core/db/messages-out.js';
import { findLearningActivityOutbound as _testOnly_findLearningActivityOutbound } from '../../extensions/learning/container-extension.js';
import { compileTelegramRichMarkdown } from '../../../../../src/shared/channels/telegram-rich-message.js';
import {
  deliverLearningTurn,
  recordLearningEvent,
  sendLearningActivity,
  updateLearningCourseTool,
  updateLearningStateTool,
} from './learning.js';
import { resultText } from './test-helpers.js';

beforeEach(() => {
  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO session_routing (id, channel_type, platform_id, thread_id)
       VALUES (1, 'telegram', 'telegram:-100', 'telegram:-100:11')`,
    )
    .run();
});

afterEach(() => closeSessionDb());

describe('dynamic learning MCP tools', () => {
  test('update_learning_course exposes the versioned lifecycle and plan schema', () => {
    expect(updateLearningCourseTool.tool).toMatchObject({
      name: 'update_learning_course',
      inputSchema: {
        required: ['action', 'expected_course_version'],
        properties: {
          action: { enum: ['save_draft', 'request_start', 'start', 'revise', 'transition_stage'] },
          expected_course_version: { type: 'integer', minimum: 0 },
          purpose: { type: 'string', minLength: 1 },
          outcomes: {
            items: {
              required: ['id', 'description'],
              properties: {
                id: { pattern: '^[A-Za-z0-9_.-]{1,64}$' },
                description: { type: 'string', minLength: 1 },
              },
            },
          },
          main_path: {
            items: {
              required: ['id', 'label'],
              properties: {
                id: { pattern: '^[A-Za-z0-9_.-]{1,64}$' },
                label: { type: 'string', minLength: 1 },
                description: { type: 'string', minLength: 1 },
                concepts: { type: 'array' },
              },
            },
          },
          learning_preferences: { type: 'array' },
          revision_summary: { type: 'string', minLength: 1 },
          reason: { type: 'string', minLength: 1 },
          stage_id: { pattern: '^[A-Za-z0-9_.-]{1,64}$' },
          stage_title: { type: 'string', minLength: 1 },
          prior_stage_outcome: { enum: ['completed', 'redirected'] },
        },
      },
    });
  });

  test('update_learning_course rejects a negative course version at validation', async () => {
    const result = await updateLearningCourseTool.handler({ action: 'save_draft', expected_course_version: -1 });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Invalid arguments for update_learning_course: expected_course_version');
    expect(getOutboundDb().prepare('SELECT COUNT(*) AS n FROM messages_out').get()).toEqual({ n: 0 });
  });

  test('update_learning_course writes one routed host-owned command with the complete plan update', async () => {
    setCurrentTurn({
      classification: 'chat',
      sessionId: 'sess-test',
      turnId: 'turn-course-proposal',
      inReplyTo: 'inbound-course-purpose',
    });
    const result = await updateLearningCourseTool.handler({
      action: 'request_start',
      expected_course_version: 4,
      purpose: 'Understand macroeconomics well enough to interpret policy news.',
      outcomes: [
        { id: 'read-policy-news', description: 'Explain the mechanism and assumptions in a policy news item.' },
      ],
      main_path: [
        {
          id: 'macro-foundations',
          label: 'Macroeconomic foundations',
          description: 'Build a small causal toolkit before using live cases.',
          concepts: ['inflation', 'output', 'interest-rates'],
        },
      ],
      learning_preferences: ['Use current news as optional transfer material.', 'Keep formulas minimal.'],
      revision_summary: 'Initial course proposal after purpose discussion.',
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('Explicitly ask the learner whether they want to start');
    const row = getOutboundDb()
      .prepare('SELECT kind, in_reply_to, channel_type, platform_id, thread_id, content FROM messages_out')
      .get() as {
      kind: string;
      in_reply_to: string | null;
      channel_type: string | null;
      platform_id: string | null;
      thread_id: string | null;
      content: string;
    };
    expect(row).toMatchObject({
      kind: 'learning_command',
      in_reply_to: 'inbound-course-purpose',
      channel_type: 'telegram',
      platform_id: 'telegram:-100',
      thread_id: 'telegram:-100:11',
    });
    expect(JSON.parse(row.content)).toEqual({
      type: 'update_learning_course',
      update: {
        action: 'request_start',
        expected_course_version: 4,
        purpose: 'Understand macroeconomics well enough to interpret policy news.',
        outcomes: [
          { id: 'read-policy-news', description: 'Explain the mechanism and assumptions in a policy news item.' },
        ],
        main_path: [
          {
            id: 'macro-foundations',
            label: 'Macroeconomic foundations',
            description: 'Build a small causal toolkit before using live cases.',
            concepts: ['inflation', 'output', 'interest-rates'],
          },
        ],
        learning_preferences: ['Use current news as optional transfer material.', 'Keep formulas minimal.'],
        revision_summary: 'Initial course proposal after purpose discussion.',
      },
    });
  });

  test('update_learning_course returns action-specific turn instructions', async () => {
    const cases = [
      ['save_draft', 'Continue the planning discussion'],
      ['request_start', 'Explicitly ask the learner whether they want to start'],
      ['start', 'End the turn without a final reply'],
      ['revise', 'Briefly tell the learner what changed'],
    ] as const;

    for (const [action, expectedText] of cases) {
      getOutboundDb().prepare('DELETE FROM messages_out').run();
      setCurrentTurn({
        classification: 'chat',
        sessionId: 'sess-test',
        turnId: `turn-${action}`,
        inReplyTo: `inbound-${action}`,
      });
      const result = await updateLearningCourseTool.handler({
        action,
        expected_course_version: 1,
        revision_summary: `${action} test`,
        ...(action === 'save_draft' || action === 'revise' ? { purpose: `${action} purpose update` } : {}),
      });
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result.content)).toContain(expectedText);
    }
  });

  test('update_learning_course queues a complete whole-plan stage transition', async () => {
    setCurrentTurn({
      classification: 'chat',
      sessionId: 'sess-test',
      turnId: 'turn-course-stage',
      inReplyTo: 'inbound-course-stage',
    });
    const result = await updateLearningCourseTool.handler({
      action: 'transition_stage',
      expected_course_version: 3,
      stage_id: 'stage-2-applications',
      stage_title: 'Stage 2 · Applications',
      prior_stage_outcome: 'redirected',
      purpose: 'Apply the foundations to a chosen specialization.',
      outcomes: [{ id: 'transfer', description: 'Transfer the framework to authentic cases.' }],
      main_path: [{ id: 'case-studio', label: 'Case studio' }],
      learning_preferences: ['Use authentic cases.'],
      revision_summary: 'Redirected from foundations into an application stage.',
      reason: 'The learner explicitly chose a different direction before completing Stage 1.',
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('prior stage was completed or redirected');
    const row = getOutboundDb().prepare('SELECT content FROM messages_out').get() as { content: string };
    expect(JSON.parse(row.content)).toEqual({
      type: 'update_learning_course',
      update: {
        action: 'transition_stage',
        expected_course_version: 3,
        purpose: 'Apply the foundations to a chosen specialization.',
        outcomes: [{ id: 'transfer', description: 'Transfer the framework to authentic cases.' }],
        main_path: [{ id: 'case-studio', label: 'Case studio' }],
        learning_preferences: ['Use authentic cases.'],
        revision_summary: 'Redirected from foundations into an application stage.',
        reason: 'The learner explicitly chose a different direction before completing Stage 1.',
        stage_id: 'stage-2-applications',
        stage_title: 'Stage 2 · Applications',
        prior_stage_outcome: 'redirected',
      },
    });
  });

  test('update_learning_course rejects an invalid action or course version before writing the outbox', async () => {
    expect(
      (
        await updateLearningCourseTool.handler({
          action: 'begin',
          expected_course_version: 0,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await updateLearningCourseTool.handler({
          action: 'save_draft',
          expected_course_version: -1,
        })
      ).isError,
    ).toBe(true);
    expect(getOutboundDb().prepare('SELECT COUNT(*) AS count FROM messages_out').get()).toEqual({ count: 0 });
  });

  test('update_learning_course enforces the same action-specific plan contract as the host', async () => {
    for (const action of ['save_draft', 'revise'] as const) {
      const result = await updateLearningCourseTool.handler({
        action,
        expected_course_version: 0,
        revision_summary: 'A summary is not a plan patch.',
      });
      expect(result.isError).toBe(true);
    }
    const start = await updateLearningCourseTool.handler({
      action: 'start',
      expected_course_version: 2,
      purpose: 'A changed purpose must be proposed before confirmation.',
    });
    expect(start.isError).toBe(true);
    const incompleteStage = await updateLearningCourseTool.handler({
      action: 'transition_stage',
      expected_course_version: 2,
      stage_id: 'stage-2',
      stage_title: 'Stage 2',
      prior_stage_outcome: 'completed',
      reason: 'Move on.',
    });
    expect(incompleteStage.isError).toBe(true);
    expect(getOutboundDb().prepare('SELECT COUNT(*) AS count FROM messages_out').get()).toEqual({ count: 0 });
  });

  test('a course update blocks every other learning mutation and a second course update in the same turn', async () => {
    setCurrentTurn({
      classification: 'chat',
      sessionId: 'sess-test',
      turnId: 'turn-course-terminal',
      inReplyTo: 'inbound-course-terminal',
    });
    expect(
      (
        await updateLearningCourseTool.handler({
          action: 'save_draft',
          expected_course_version: 0,
          purpose: 'Learn causal reasoning.',
        })
      ).isError,
    ).toBeFalsy();

    const activity = await sendLearningActivity.handler({
      frontier_version: 0,
      move: 'orient',
      goal_ids: ['goal-1'],
      activity_reason: 'learner_request',
      continuation_policy: 'stop_after_feedback',
      target_concepts: ['causality'],
      lead_text: 'Start practising.',
      title: 'Practice',
      prompt: 'Explain one causal link.',
      response_kind: 'text_reply',
      actions: [],
    });
    const evidence = await recordLearningEvent.handler({
      move: 'reflect',
      response: { observation: 'learner changed the course purpose' },
    });
    const state = await updateLearningStateTool.handler({
      event: 'teaching_delivered',
      expected_episode_version: 0,
      delivery: { kind: 'teaching', summary: 'Taught one segment.', goal_ids: ['goal-1'] },
    });
    const duplicate = await updateLearningCourseTool.handler({
      action: 'save_draft',
      expected_course_version: 1,
    });

    expect(activity.isError).toBe(true);
    expect(evidence.isError).toBe(true);
    expect(state.isError).toBe(true);
    expect(duplicate.isError).toBe(true);
    expect(getOutboundDb().prepare('SELECT kind, in_reply_to, content FROM messages_out').all()).toEqual([
      {
        kind: 'learning_command',
        in_reply_to: 'inbound-course-terminal',
        content: JSON.stringify({
          type: 'update_learning_course',
          update: {
            action: 'save_draft',
            expected_course_version: 0,
            purpose: 'Learn causal reasoning.',
          },
        }),
      },
    ]);
  });

  test('an activity, evidence event, or episode transition blocks a later course update in the same turn', async () => {
    const resetTurn = (suffix: string): void => {
      getOutboundDb().prepare('DELETE FROM messages_out').run();
      setCurrentTurn({
        classification: 'chat',
        sessionId: 'sess-test',
        turnId: `turn-before-course-${suffix}`,
        inReplyTo: `inbound-before-course-${suffix}`,
      });
    };
    const courseUpdate = () =>
      updateLearningCourseTool.handler({
        action: 'revise',
        expected_course_version: 2,
        purpose: 'Change the durable emphasis.',
        revision_summary: 'Change the durable emphasis.',
      });

    resetTurn('activity');
    expect(
      (
        await sendLearningActivity.handler({
          frontier_version: 0,
          move: 'practice',
          goal_ids: ['goal-1'],
          activity_reason: 'learner_request',
          continuation_policy: 'stop_after_feedback',
          target_concepts: ['causality'],
          lead_text: 'Try one example.',
          title: 'Practice',
          prompt: 'Explain the causal chain.',
          response_kind: 'text_reply',
          actions: [],
        })
      ).isError,
    ).toBeFalsy();
    expect((await courseUpdate()).isError).toBe(true);

    resetTurn('evidence');
    expect(
      (
        await recordLearningEvent.handler({
          move: 'reflect',
          response: { observation: 'learner reflected on a prior explanation' },
        })
      ).isError,
    ).toBeFalsy();
    expect((await courseUpdate()).isError).toBe(true);

    resetTurn('state');
    expect(
      (
        await deliverLearningTurn.handler({
          text: 'Taught one segment.',
          event: 'teaching_delivered',
          expected_episode_version: 3,
          delivery: { kind: 'teaching', summary: 'Taught one segment.', goal_ids: ['goal-1'] },
        })
      ).isError,
    ).toBeFalsy();
    expect((await courseUpdate()).isError).toBe(true);
  });

  test('deliver_learning_turn rejects a summary that is a copied internal message reference', async () => {
    getOutboundDb().prepare('DELETE FROM messages_out').run();
    setCurrentTurn({
      classification: 'chat',
      sessionId: 'sess-test',
      turnId: 'turn-internal-summary',
      inReplyTo: 'inbound-internal-summary',
    });
    for (const summary of [
      'message206继续m4，先复习',
      '  <context>补充</context>',
      'msg_12 follow-up',
      '先讲配色。回应message49，补充',
      '讲解了对比，继续m4的内容',
      'message 206 follow-up',
      'Message-206: recap',
      'ｍｅｓｓａｇｅ２０６继续ｍ４，先复习',
    ]) {
      const result = await deliverLearningTurn.handler({
        text: 'Taught one segment.',
        event: 'teaching_delivered',
        expected_episode_version: 3,
        delivery: { kind: 'teaching', summary, goal_ids: ['goal-1'] },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('shown to the student') });
    }
    expect(getOutboundDb().prepare('SELECT COUNT(*) AS count FROM messages_out').get()).toEqual({ count: 0 });
  });

  test('send_learning_activity rejects legacy calls before writing any visible row', async () => {
    const result = await sendLearningActivity.handler({
      frontier_version: 3,
      move: 'predict',
      goal_ids: ['O3-distinctions'],
      activity_reason: 'diagnostic',
      continuation_policy: 'stop_after_feedback',
      target_concepts: ['real-return'],
      title: '购买力会怎样？',
      prompt: '利率 3%，通胀 5%。',
      response_kind: 'prediction',
      actions: [{ key: 'down', label: '下降' }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text' });
    expect(getOutboundDb().prepare('SELECT COUNT(*) AS count FROM messages_out').get()).toEqual({ count: 0 });
  });

  test('send_learning_activity writes feedback before the typed activity card', async () => {
    const result = await sendLearningActivity.handler({
      frontier_version: 3,
      move: 'predict',
      goal_ids: ['O3-distinctions'],
      activity_reason: 'diagnostic',
      continuation_policy: 'stop_after_feedback',
      target_concepts: ['real-return'],
      lead_text: '对，名义利率低于通胀时，购买力会下降。',
      title: '购买力会怎样？',
      prompt: '利率 3%，通胀 5%。',
      response_kind: 'prediction',
      actions: [
        { key: 'up', label: '上升' },
        { key: 'down', label: '下降' },
      ],
    });
    expect(result.isError).toBeFalsy();
    const rows = getOutboundDb().prepare('SELECT seq, kind, content FROM messages_out ORDER BY seq').all() as Array<{
      seq: number;
      kind: string;
      content: string;
    }>;
    expect(rows).toHaveLength(2);
    expect(rows[0]!.seq).toBeLessThan(rows[1]!.seq);
    expect(rows[0]!.kind).toBe('chat');
    const lead = JSON.parse(rows[0]!.content);
    const activity = JSON.parse(rows[1]!.content);
    expect(lead).toEqual({
      text: '对，名义利率低于通胀时，购买力会下降。',
      learning_activity_lead: activity.learning_activity,
    });
    expect(rows[1]!.kind).toBe('chat');
    expect(activity.type).toBe('learning_activity');
    expect(activity.learning_activity).toMatchObject({
      schema: 'nanoclaw.learning-ui.v1',
      frontier_version: 3,
      move: 'predict',
    });
  });

  test('record_learning_event writes a host-owned command without chat delivery', async () => {
    const result = await recordLearningEvent.handler({
      move: 'self_explain',
      concept_id: 'retrieval-cue',
      response: { observation: 'learner explained a changed example' },
      correctness: true,
      frontier_patch: { active_concepts: ['retrieval-cue'] },
    });
    expect(result.isError).toBeFalsy();
    const row = getOutboundDb().prepare('SELECT kind, content FROM messages_out').get() as {
      kind: string;
      content: string;
    };
    expect(row.kind).toBe('learning_command');
    expect(JSON.parse(row.content)).toMatchObject({
      type: 'record_learning_event',
      evidence: { move: 'self_explain', concept_id: 'retrieval-cue' },
    });
  });

  test('rejects a later activity after same-turn evidence instead of predicting a future version', async () => {
    setCurrentTurn({
      classification: 'chat',
      sessionId: 'sess-test',
      turnId: 'turn-test',
      inReplyTo: 'inbound-1',
    });
    const recorded = await recordLearningEvent.handler({
      move: 'self_explain',
      concept_id: 'real-return',
      response: { observation: 'learner explained the difference' },
      correctness: true,
    });
    expect(recorded.isError).toBeFalsy();

    const sent = await sendLearningActivity.handler({
      frontier_version: 3,
      move: 'transfer',
      goal_ids: ['O7-transfer'],
      activity_reason: 'transfer',
      continuation_policy: 'stop_after_feedback',
      target_concepts: ['real-return'],
      lead_text: '你的解释已经抓住了名义与实际的区别。',
      title: '换一个情形',
      prompt: '利率 4%，通胀 5%，购买力怎样变化？',
      response_kind: 'prediction',
      actions: [{ key: 'down', label: '下降' }],
    });
    expect(sent.isError).toBe(true);
    expect(getOutboundDb().prepare('SELECT kind, in_reply_to FROM messages_out').all()).toEqual([
      { kind: 'learning_command', in_reply_to: 'inbound-1' },
    ]);
  });

  test('rejects a frontier write after an activity was queued in the same turn', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-test', inReplyTo: 'inbound-2' });
    const sent = await sendLearningActivity.handler({
      frontier_version: 0,
      move: 'compare',
      goal_ids: ['O2-causal'],
      activity_reason: 'diagnostic',
      continuation_policy: 'stop_after_feedback',
      target_concepts: ['causal-reasoning'],
      lead_text: '先判断这项证据能支持多强的结论。',
      title: '证据判断',
      prompt: '随机分配后出现组间差异，最直接支持什么？',
      response_kind: 'single_choice',
      actions: [{ key: 'specific', label: '针对该干预的短期因果影响' }],
    });
    expect(sent.isError).toBeFalsy();

    const recorded = await recordLearningEvent.handler({
      move: 'compare',
      response: { observation: 'learner requested a comparison' },
      frontier_patch: { active_concepts: ['causal-reasoning'] },
    });
    expect(recorded.isError).toBe(true);
    expect(recorded.content[0]).toMatchObject({ type: 'text' });
    expect(
      getOutboundDb().prepare("SELECT COUNT(*) AS count FROM messages_out WHERE kind = 'learning_command'").get(),
    ).toEqual({
      count: 0,
    });
  });

  test('rejects a second learning activity in the same provider turn', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-test', inReplyTo: 'inbound-3' });
    const args = {
      frontier_version: 0,
      move: 'self_explain',
      goal_ids: ['O7-transfer'],
      activity_reason: 'learner_request',
      continuation_policy: 'stop_after_feedback',
      target_concepts: ['real-return'],
      lead_text: 'Use your own words.',
      title: 'Explain the idea',
      prompt: 'Why can a positive nominal return still lose purchasing power?',
      response_kind: 'text_reply',
      actions: [],
    };
    expect((await sendLearningActivity.handler(args)).isError).toBeFalsy();
    expect((await sendLearningActivity.handler({ ...args, title: 'Duplicate' })).isError).toBe(true);
    expect(
      getOutboundDb()
        .prepare(
          "SELECT COUNT(*) AS count FROM messages_out WHERE json_extract(content, '$.type') = 'learning_activity'",
        )
        .get(),
    ).toEqual({ count: 1 });
  });

  test('owns evidence, visible feedback, and completion for a text activity response', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-test', inReplyTo: 'inbound-4' });
    const result = await recordLearningEvent.handler({
      activity_id: 'la-active',
      move: 'self_explain',
      response: { explanation: 'Inflation changes what the balance can buy.' },
      feedback_text: 'Correct: the account balance and purchasing power are different measures.',
      feedback_summary: 'Connected nominal and real return.',
      feedback_goal_ids: ['O3-distinctions'],
    });
    expect(result.isError).toBeFalsy();
    const rows = getOutboundDb()
      .prepare('SELECT kind, in_reply_to, content FROM messages_out ORDER BY seq')
      .all() as Array<{
      kind: string;
      in_reply_to: string | null;
      content: string;
    }>;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.in_reply_to === 'inbound-4')).toBe(true);
    expect(JSON.parse(rows[0]!.content)).toMatchObject({
      type: 'record_learning_event',
      evidence: { activity_id: 'la-active' },
    });
    expect(rows[1]).toMatchObject({ kind: 'chat' });
    expect(JSON.parse(rows[1]!.content)).toEqual({
      type: 'learning_feedback',
      text: 'Correct: the account balance and purchasing power are different measures.',
      learning_feedback: {
        activity_id: 'la-active',
        delivery: {
          kind: 'feedback',
          summary: 'Connected nominal and real return.',
          goal_ids: ['O3-distinctions'],
        },
      },
    });
    expect(
      (
        await recordLearningEvent.handler({
          activity_id: 'la-active',
          move: 'self_explain',
          response: { explanation: 'duplicate' },
          feedback_text: 'Duplicate feedback.',
          feedback_summary: 'Duplicate.',
          feedback_goal_ids: ['O3-distinctions'],
        })
      ).isError,
    ).toBe(true);
    expect(getOutboundDb().prepare('SELECT COUNT(*) AS count FROM messages_out').get()).toEqual({ count: 2 });
  });

  test('rejects an automatic activity after teaching in the same turn', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-test', inReplyTo: 'inbound-5' });
    await deliverLearningTurn.handler({
      text: 'Explained purchasing power.',
      event: 'teaching_delivered',
      expected_episode_version: 2,
      delivery: { kind: 'teaching', summary: 'Explained purchasing power.', goal_ids: ['O3-distinctions'] },
    });
    const result = await sendLearningActivity.handler({
      frontier_version: 0,
      move: 'retrieve',
      goal_ids: ['O3-distinctions'],
      activity_reason: 'diagnostic',
      continuation_policy: 'stop_after_feedback',
      target_concepts: ['purchasing-power'],
      lead_text: 'Now answer another question.',
      title: 'Automatic quiz',
      prompt: 'What is purchasing power?',
      response_kind: 'text_reply',
      actions: [],
    });
    expect(result.isError).toBe(true);
  });

  test('derives teaching delivery goal ids from focus outcomes before queueing', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-test', inReplyTo: 'inbound-5b' });
    const result = await deliverLearningTurn.handler({
      text: 'Explained the time value of money.',
      event: 'teaching_delivered',
      expected_episode_version: 2,
      focus_outcomes: ['O2-causal', 'O7-transfer'],
      delivery: { kind: 'teaching', summary: 'Explained the time value of money.' },
    });

    expect(result.isError).toBeFalsy();
    const row = getOutboundDb().prepare('SELECT kind, content FROM messages_out').get() as {
      kind: string;
      content: string;
    };
    expect(row.kind).toBe('chat');
    expect(JSON.parse(row.content)).toMatchObject({
      type: 'learning_turn',
      text: 'Explained the time value of money.',
      learning_turn: {
        state_update: {
          focus_outcomes: ['O2-causal', 'O7-transfer'],
          delivery: { goal_ids: ['O2-causal', 'O7-transfer'] },
        },
      },
    });
  });

  test('rejects teaching with no delivery goals before writing the outbox', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-test', inReplyTo: 'inbound-5c' });
    const result = await deliverLearningTurn.handler({
      text: 'Explained the time value of money.',
      event: 'teaching_delivered',
      expected_episode_version: 2,
      delivery: { kind: 'teaching', summary: 'Explained the time value of money.' },
    });

    expect(result.isError).toBe(true);
    expect(getOutboundDb().prepare('SELECT COUNT(*) AS count FROM messages_out').get()).toEqual({ count: 0 });
  });

  test('rejects ambiguous return and incomplete advance navigation before writing the outbox', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-nav', inReplyTo: 'inbound-nav' });
    const ambiguousReturn = await deliverLearningTurn.handler({
      text: 'Return and also move to a new module.',
      event: 'return_to_main',
      expected_episode_version: 3,
      main_path_position: 'emergence_of_communities',
    });
    const incompleteAdvance = await deliverLearningTurn.handler({
      text: 'Advance without naming the destination.',
      event: 'advance_main_path',
      expected_episode_version: 3,
      from_position: 'purchasing_power_module',
    });

    expect(ambiguousReturn.isError).toBe(true);
    expect(JSON.stringify(ambiguousReturn.content)).toContain('restores the saved detour anchor');
    expect(incompleteAdvance.isError).toBe(true);
    expect(JSON.stringify(incompleteAdvance.content)).toContain('requires main_path_position');
    expect(getOutboundDb().prepare('SELECT COUNT(*) AS count FROM messages_out').get()).toEqual({ count: 0 });
  });

  test('advance_main_path is rejected before writing the outbox when from_position is missing', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-nav2', inReplyTo: 'inbound-nav2' });
    const result = await deliverLearningTurn.handler({
      text: 'Move to the next module.',
      event: 'advance_main_path',
      main_path_position: 'emergence_of_communities',
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('requires from_position');
    expect(getOutboundDb().prepare('SELECT COUNT(*) AS count FROM messages_out').get()).toEqual({ count: 0 });
  });

  test('advance_main_path carries from_position into the state update without requiring expected_episode_version', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-nav3', inReplyTo: 'inbound-nav3' });
    const result = await deliverLearningTurn.handler({
      text: 'Moving on to the next module.',
      event: 'advance_main_path',
      main_path_position: 'emergence_of_communities',
      from_position: 'purchasing_power_module',
    });

    expect(result.isError).toBeFalsy();
    const row = getOutboundDb().prepare('SELECT content FROM messages_out').get() as { content: string };
    expect(JSON.parse(row.content)).toMatchObject({
      learning_turn: {
        state_update: {
          event: 'advance_main_path',
          main_path_position: 'emergence_of_communities',
          from_position: 'purchasing_power_module',
        },
      },
    });
    expect(JSON.parse(row.content).learning_turn.state_update).not.toHaveProperty('expected_episode_version');
  });

  test('rejects every same-turn post-feedback activity, including an explicitly requested drill', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-test', inReplyTo: 'inbound-6' });
    await updateLearningStateTool.handler({
      event: 'feedback_delivered',
      expected_episode_version: 2,
      activity_id: 'la-active',
      feedback_text: 'Feedback complete.',
      delivery: { kind: 'feedback', summary: 'Feedback complete.', goal_ids: ['O3-distinctions'] },
    });
    const base = {
      frontier_version: 1,
      move: 'retrieve',
      goal_ids: ['O3-distinctions'],
      target_concepts: ['purchasing-power'],
      lead_text: 'You explicitly asked to keep drilling.',
      title: 'Requested drill',
      prompt: 'Explain the changed case.',
      response_kind: 'text_reply',
      actions: [],
    };
    expect(
      (
        await sendLearningActivity.handler({
          ...base,
          activity_reason: 'diagnostic',
          continuation_policy: 'stop_after_feedback',
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await sendLearningActivity.handler({
          ...base,
          activity_reason: 'learner_request',
          continuation_policy: 'learner_requested_drill',
        })
      ).isError,
    ).toBe(true);
    const rows = getOutboundDb().prepare('SELECT kind, in_reply_to, content FROM messages_out').all() as Array<{
      kind: string;
      in_reply_to: string | null;
      content: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'chat', in_reply_to: 'inbound-6' });
    expect(JSON.parse(rows[0]!.content)).toMatchObject({
      type: 'learning_feedback',
      learning_feedback: { activity_id: 'la-active', expected_episode_version: 2 },
    });
  });

  test('update_learning_state completes feedback_delivered without expected_episode_version and omits it from the payload', async () => {
    setCurrentTurn({
      classification: 'chat',
      sessionId: 'sess-test',
      turnId: 'turn-nover',
      inReplyTo: 'inbound-nover',
    });
    const result = await updateLearningStateTool.handler({
      event: 'feedback_delivered',
      activity_id: 'la-active',
      feedback_text: 'Feedback complete.',
      delivery: { kind: 'feedback', summary: 'Feedback complete.', goal_ids: ['O3-distinctions'] },
    });

    expect(result.isError).toBeFalsy();
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.not.stringContaining('episode version') });
    const row = getOutboundDb().prepare('SELECT content FROM messages_out').get() as { content: string };
    const learningFeedback = JSON.parse(row.content).learning_feedback as Record<string, unknown>;
    expect(Object.keys(learningFeedback)).not.toContain('expected_episode_version');
  });

  test('marks the row send_learning_activity actually wrote as owning the provider final text', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-test', inReplyTo: 'inbound-7' });
    const sent = await sendLearningActivity.handler({
      frontier_version: 1,
      move: 'retrieve',
      goal_ids: ['O3-distinctions'],
      activity_reason: 'spaced_review',
      continuation_policy: 'stop_after_feedback',
      target_concepts: ['real-return'],
      lead_text: '先反馈',
      title: '再出题',
      prompt: '为什么名义收益为正也可能亏损购买力？',
      response_kind: 'text_reply',
      actions: [],
    });
    expect(sent.isError).toBeFalsy();

    const visible = getOutboundDb()
      .prepare("SELECT id, json_extract(content, '$.text') AS text FROM messages_out WHERE kind = 'chat' ORDER BY seq")
      .all() as Array<{ id: string; text: string }>;
    expect(visible).toHaveLength(2);
    expect(_testOnly_findLearningActivityOutbound(visible)).toEqual(visible[1]!);
    expect(_testOnly_findLearningActivityOutbound([visible[0]!])).toBeUndefined();
  });

  test('ignores a plain reply that merely shares the activity id prefix', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-test', inReplyTo: 'inbound-8' });
    writeMessageOut({
      id: 'la-not-an-activity',
      in_reply_to: 'inbound-8',
      kind: 'chat',
      platform_id: 'telegram:-100',
      channel_type: 'telegram',
      thread_id: 'telegram:-100:11',
      content: JSON.stringify({ text: '普通回复' }),
    });
    expect(_testOnly_findLearningActivityOutbound([{ id: 'la-not-an-activity', text: '普通回复' }])).toBeUndefined();
  });

  test('finds the card even if the activity id is minted with a different prefix', () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-test', inReplyTo: 'inbound-9' });
    writeMessageOut({
      id: 'activity-2026',
      in_reply_to: 'inbound-9',
      kind: 'chat',
      platform_id: 'telegram:-100',
      channel_type: 'telegram',
      thread_id: 'telegram:-100:11',
      content: JSON.stringify({ type: 'learning_activity', text: '**题目**\n\n内容' }),
    });
    expect(_testOnly_findLearningActivityOutbound([{ id: 'activity-2026', text: '**题目**\n\n内容' }])).toEqual({
      id: 'activity-2026',
      text: '**题目**\n\n内容',
    });
  });

  test('answers every same-turn exclusivity question from a single scan of the turn', async () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-test', turnId: 'turn-test', inReplyTo: 'inbound-10' });
    const db = getOutboundDb() as unknown as { prepare: (sql: string) => unknown };
    const original = db.prepare.bind(db);
    const turnScans: string[] = [];
    db.prepare = (sql: string) => {
      if (sql.includes('FROM messages_out WHERE timestamp >=')) turnScans.push(sql);
      return original(sql);
    };
    try {
      const result = await deliverLearningTurn.handler({
        text: 'Explained real return.',
        event: 'teaching_delivered',
        expected_episode_version: 3,
        delivery: { kind: 'teaching', summary: 'Explained real return.', goal_ids: ['O3-distinctions'] },
      });
      expect(result.isError).toBeFalsy();
    } finally {
      delete (db as { prepare?: unknown }).prepare;
    }
    expect(turnScans).toHaveLength(1);
  });

  test('keeps reported percentage arithmetic as copyable Telegram text', () => {
    expect(compileTelegramRichMarkdown('精确地说是 $103÷105≈98\\%$。').markdown).toBe('精确地说是 103÷105≈98%。');
    expect(compileTelegramRichMarkdown('精确些是 $1.06÷1.04-1≈1.9\\%$。').markdown).toBe('精确些是 1.06÷1.04-1≈1.9%。');
    expect(compileTelegramRichMarkdown('$x^2$ and $$1+2$$').markdown).toBe('$x^2$ and $$1+2$$');
    expect(compileTelegramRichMarkdown('`$1+2$` and $100-$200').markdown).toBe('`$1+2$` and $100-$200');
  });
});
