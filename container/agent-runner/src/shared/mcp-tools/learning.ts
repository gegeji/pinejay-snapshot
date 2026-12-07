import {
  LEARNING_ACTIVITY_REASONS as ACTIVITY_REASONS,
  LEARNING_CONTINUATION_POLICIES as CONTINUATION_POLICIES,
  LEARNING_COURSE_UPDATE_ACTIONS as COURSE_UPDATE_ACTIONS,
  LEARNING_DELIVERY_KINDS as DELIVERY_KINDS,
  LEARNING_MOVES as MOVES,
  LEARNING_RESPONSE_KINDS as RESPONSE_KINDS,
} from '@shared/learning-vocabulary.js';

import { getCurrentTurn } from '../../core/db/current-turn.js';
import { getOutboundDb } from '../../core/db/connection.js';
import { writeMessageOut } from '../../core/db/messages-out.js';
import { getSessionRouting } from '../../core/db/session-routing.js';
import { newId } from '@shared/ids.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';

const fold = (text: string): string => text.replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
const MESSAGE_NUMBER = /(?<![a-z])(?:message|msg)_?\d+/i;
const LEADING_MESSAGE_NUMBER = /^\s*(?:message|msg)[\s_-]?\d+/i;
const PATH_CODE = /(?:继续|回应)\s*m\d+(?![a-z0-9])|(?<![a-z0-9])m\d+\s*(?:继续|回应)/i;
function isInternalPromptSummary(summary: string): boolean {
  const text = fold(summary);
  return (
    MESSAGE_NUMBER.test(text) ||
    LEADING_MESSAGE_NUMBER.test(text) ||
    PATH_CODE.test(text) ||
    /^\s*<\/?[a-z][\w-]*[\s>]/i.test(text)
  );
}

const VISIBLE_STATE_EVENTS = ['teaching_delivered', 'enter_detour', 'return_to_main', 'advance_main_path'] as const;

function learningAnchor(): string | null {
  const turn = getCurrentTurn();
  return turn?.learningAnchorId ?? turn?.inReplyTo ?? null;
}

interface TurnOutboundRow {
  kind: string;
  content: Record<string, unknown> | null;
}

function scanTurnOutbound(): TurnOutboundRow[] {
  const turn = getCurrentTurn();
  if (!turn || turn.classification === 'no-turn') return [];
  const rows = getOutboundDb()
    .prepare('SELECT kind, content FROM messages_out WHERE timestamp >= ? ORDER BY seq')
    .all(turn.startedAt) as Array<{ kind: string; content: string }>;
  return rows.map((row) => {
    try {
      return { kind: row.kind, content: JSON.parse(row.content) as Record<string, unknown> };
    } catch {
      return { kind: row.kind, content: null };
    }
  });
}

function learningActivityAlreadyQueued(scan: TurnOutboundRow[]): boolean {
  return scan.some((row) => row.content?.type === 'learning_activity');
}

function learningEvidenceQueued(scan: TurnOutboundRow[]): boolean {
  return scan.some((row) => row.kind === 'learning_command' && row.content?.type === 'record_learning_event');
}

function learningCourseUpdateQueued(scan: TurnOutboundRow[]): boolean {
  return scan.some((row) => row.kind === 'learning_command' && row.content?.type === 'update_learning_course');
}

function learningStateEventsQueued(scan: TurnOutboundRow[]): string[] {
  return scan.flatMap((row) => {
    const content = row.content;
    if (!content) return [];
    if (content.type === 'learning_feedback') return ['feedback_delivered'];
    if (content.type === 'learning_turn') {
      const turn = content.learning_turn as Record<string, unknown> | undefined;
      const update = turn?.state_update as Record<string, unknown> | undefined;
      return typeof update?.event === 'string' ? [update.event] : [];
    }
    if (content.type !== 'update_learning_state') return [];
    const update = content.update as Record<string, unknown> | undefined;
    return typeof update?.event === 'string' ? [update.event] : [];
  });
}

const GOAL_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const ACTIVITY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const EPISODE_VERSION_DESCRIPTION =
  'Advisory only; the host no longer enforces it and it is not required. Omit it — do not compute or predict one.';
const DELIVERY_SUMMARY_DESCRIPTION =
  "Shown to the student as this lesson's record. One plain sentence on what was taught; never a message id, tag or copied prompt line.";

const deliverLearningTurnInput = z.object({
  text: z.string().min(1).max(12000),
  event: z.enum(VISIBLE_STATE_EVENTS),
  expected_episode_version: z.int().min(0).optional().describe(EPISODE_VERSION_DESCRIPTION),
  from_position: z
    .string()
    .max(160)
    .optional()
    .describe(
      'Required when event is advance_main_path. Copy main_path_position from <learning_context> verbatim — the current position, not the destination. The host rejects only if this no longer matches the live position when the command applies.',
    ),
  main_path_position: z.string().max(160).optional(),
  focus_outcomes: z.array(z.string()).max(12).optional(),
  detour_question: z.string().max(1000).optional(),
  related_concepts: z.array(z.string()).max(12).optional(),
  delivery: z
    .object({
      kind: z.enum(DELIVERY_KINDS),
      summary: z.string().max(1000).describe(DELIVERY_SUMMARY_DESCRIPTION),
      goal_ids: z.array(z.string()).max(8).optional(),
    })
    .optional(),
});

type DeliverLearningTurnInput = z.infer<typeof deliverLearningTurnInput>;

type VisibleStateUpdate = Omit<DeliverLearningTurnInput, 'text'>;

function normalizeVisibleStateUpdate(update: VisibleStateUpdate): VisibleStateUpdate | string {
  if (update.event === 'return_to_main' && update.main_path_position !== undefined) {
    return 'return_to_main restores the saved detour anchor; omit main_path_position. Use advance_main_path to enter a different module.';
  }
  if (update.event === 'advance_main_path' && !update.main_path_position?.trim()) {
    return 'advance_main_path requires main_path_position; no reply was queued.';
  }
  if (update.event === 'teaching_delivered') {
    const { delivery } = update;
    const goalIds = delivery?.goal_ids === undefined ? update.focus_outcomes : delivery.goal_ids;
    const validGoalIds =
      goalIds !== undefined && goalIds.length > 0 && goalIds.length <= 8 && goalIds.every((goal) => goal.length > 0);
    if (!delivery || !delivery.summary.trim() || !goalIds || !validGoalIds) {
      return 'teaching_delivered requires a valid delivery and 1-8 goal ids. Pass focus_outcomes or delivery.goal_ids; no reply was queued.';
    }
    if (isInternalPromptSummary(delivery.summary)) {
      return 'delivery.summary is shown to the student as the lesson record. Write one plain sentence about what was taught, with no message number (message206) and no path code (继续m4), and no tag; no reply was queued.';
    }
    return { ...update, delivery: { ...delivery, goal_ids: goalIds } };
  }
  return update;
}

function linkedLearningEvidenceQueued(scan: TurnOutboundRow[]): boolean {
  return scan.some((row) => {
    if (row.kind !== 'learning_command' || row.content?.type !== 'record_learning_event') return false;
    const evidence = row.content.evidence as Record<string, unknown> | undefined;
    return typeof evidence?.activity_id === 'string';
  });
}

export const sendLearningActivity = defineTool({
  name: 'send_learning_activity',
  description:
    'Send one goal-linked, non-blocking learning activity when it has a specific pedagogical reason and the episode is ready. Never use it for a broad start/continue request unless the learner explicitly asked for practice or retrieval. A turn that already recorded evidence, taught, navigated, or completed feedback must return control instead of adding an activity; even an explicit drill continues only after the learner sends the next turn. Prefer self-explanation, causal reasoning, comparison, news interpretation, and transfer over recognition-only questions. Pass the frontier version from <learning_context>; the host enforces one unresolved activity. This tool owns the complete visible transition; after it succeeds, end the turn without another user-visible reply.',
  input: z.object({
    frontier_version: z.int().min(0),
    move: z.enum(MOVES),
    goal_ids: z.array(z.string().regex(GOAL_ID)).min(1).max(8),
    activity_reason: z.enum(ACTIVITY_REASONS),
    continuation_policy: z.enum(CONTINUATION_POLICIES),
    target_concepts: z.array(z.string()).max(12),
    lead_text: z
      .string()
      .min(1)
      .max(800)
      .describe(
        'Concise feedback on the learner response, or brief framing when there is no prior response. It is delivered immediately before the activity card.',
      ),
    title: z.string().max(120),
    prompt: z.string().max(1800),
    response_kind: z.enum(RESPONSE_KINDS),
    actions: z
      .array(
        z.object({
          key: z.string().regex(/^[A-Za-z0-9_.-]{1,32}$/),
          label: z.string().max(80),
          selected_label: z.string().max(100).optional(),
          value: z.unknown().optional(),
          evidence_key: z.string().max(80).optional(),
        }),
      )
      .max(8),
    accessibility_summary: z.string().max(500).optional(),
  }),
  async handler(args) {
    const turnScan = scanTurnOutbound();
    if (learningCourseUpdateQueued(turnScan)) {
      return err(
        'A course plan update is already queued in this turn. End the turn without sending a learning activity.',
      );
    }
    if (learningActivityAlreadyQueued(turnScan)) {
      return err('A learning activity is already queued in this turn. End the turn without sending another one.');
    }
    if (learningStateEventsQueued(turnScan).length > 0 || learningEvidenceQueued(turnScan)) {
      return err(
        'This turn already recorded evidence, taught, navigated, or completed feedback. Stop and return control to the learner; an explicit drill can continue after the learner sends the next turn.',
      );
    }
    const routing = getSessionRouting();
    const inReplyTo = learningAnchor();
    if (!routing.channel_type || !routing.platform_id) return err('current session has no channel routing');
    const leadText = args.lead_text.trim();
    if (!leadText) {
      return err(
        'lead_text is required. Call send_learning_activity again with lead_text set to the exact feedback or framing text you already drafted; the tool will deliver it before the card. Do not leave that text for the final reply.',
      );
    }
    const activityId = newId('la');
    const effectiveFrontierVersion = args.frontier_version;
    const manifest = {
      schema: 'nanoclaw.learning-ui.v1',
      activity_id: activityId,
      frontier_version: effectiveFrontierVersion,
      move: args.move,
      goal_ids: args.goal_ids,
      activity_reason: args.activity_reason,
      continuation_policy: args.continuation_policy,
      target_concepts: args.target_concepts,
      title: args.title,
      prompt: args.prompt,
      response_kind: args.response_kind,
      actions: args.actions,
      accessibility_summary: args.accessibility_summary,
    };
    writeMessageOut({
      id: newId('lf'),
      in_reply_to: inReplyTo,
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ text: leadText, learning_activity_lead: manifest }),
    });
    writeMessageOut({
      id: activityId,
      in_reply_to: inReplyTo,
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({
        type: 'learning_activity',
        text: `**${args.title}**\n\n${args.prompt}`,
        learning_activity: manifest,
      }),
    });
    return ok(
      `Feedback and learning activity queued in order (id: ${activityId}, frontier version: ${effectiveFrontierVersion}). All visible content for this turn has been sent; end the turn without a final reply.`,
    );
  },
});

export const recordLearningEvent = defineTool({
  name: 'record_learning_event',
  description:
    'Record compact learning evidence and optionally patch the evidence frontier. Use for text/voice replies or observations not captured by a learning button. When activity_id answers the active text/voice card, also pass feedback_text, feedback_summary, and feedback_goal_ids: the host records evidence, delivers visible feedback, and completes feedback only after delivery succeeds. End the turn without a final reply. A later activity requires a new learner turn. Never store a full private transcript or audio payload.',
  input: z.object({
    move: z.enum(MOVES),
    activity_id: z
      .string()
      .regex(ACTIVITY_ID)
      .optional()
      .describe('Required when this evidence answers the active text_reply or voice_reply activity.'),
    feedback_text: z
      .string()
      .min(1)
      .max(1200)
      .optional()
      .describe('Required with activity_id. Exact specific feedback delivered to the learner by this tool.'),
    feedback_summary: z
      .string()
      .min(1)
      .max(1000)
      .optional()
      .describe('Required with activity_id. Compact durable summary of the feedback.'),
    feedback_goal_ids: z
      .array(z.string().regex(GOAL_ID))
      .min(1)
      .max(8)
      .optional()
      .describe('Required with activity_id. Course outcomes served by the feedback.'),
    concept_id: z.string().max(120).optional(),
    evidence_key: z.string().max(120).optional(),
    response: z.unknown(),
    correctness: z.boolean().nullable().optional(),
    confidence: z.number().min(0).max(1).nullable().optional(),
    frontier_patch: z
      .object({
        active_question: z.string().max(1000).optional(),
        active_concepts: z.array(z.string()).max(24).optional(),
        prerequisite_gaps: z.array(z.string()).max(24).optional(),
        open_inquiries: z.array(z.string()).max(24).optional(),
        evidence_summary: z.array(z.unknown()).max(24).optional(),
        review_due: z.array(z.unknown()).max(24).optional(),
        next_move_candidates: z.array(z.enum(MOVES)).max(12).optional(),
      })
      .optional(),
  }),
  async handler(args) {
    const turnScan = scanTurnOutbound();
    if (learningCourseUpdateQueued(turnScan)) {
      return err(
        'A course plan update is already queued in this turn, so this evidence was not queued. End the turn without another learning operation.',
      );
    }
    if (learningActivityAlreadyQueued(turnScan)) {
      return err(
        'A learning activity is already queued in this turn, so this evidence was not queued. End the turn now. On a future turn, record evidence before calling send_learning_activity.',
      );
    }
    const routing = getSessionRouting();
    const inReplyTo = learningAnchor();
    const activityId = args.activity_id ?? null;
    if (activityId && (linkedLearningEvidenceQueued(turnScan) || learningStateEventsQueued(turnScan).length > 0)) {
      return err(
        'This turn already queued the active activity response or another episode transition. Do not record the response twice.',
      );
    }
    const {
      feedback_text: feedbackText,
      feedback_summary: feedbackSummary,
      feedback_goal_ids: feedbackGoalIds,
      ...evidence
    } = args;
    let feedback: { text: string; summary: string; goalIds: string[] } | null = null;
    if (activityId) {
      if (
        !feedbackText?.trim() ||
        !feedbackSummary?.trim() ||
        isInternalPromptSummary(feedbackSummary) ||
        !feedbackGoalIds
      ) {
        return err(
          'A linked text/voice activity response requires feedback_text, a student-readable feedback_summary (not a message reference or tag), and feedback_goal_ids. Retry this tool with all feedback fields; do not send feedback as a final reply.',
        );
      }
      feedback = { text: feedbackText.trim(), summary: feedbackSummary.trim(), goalIds: feedbackGoalIds };
    }
    writeMessageOut({
      id: newId('lecmd'),
      in_reply_to: inReplyTo,
      kind: 'learning_command',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ type: 'record_learning_event', evidence }),
    });
    if (activityId && feedback) {
      writeMessageOut({
        id: newId('lf'),
        in_reply_to: inReplyTo,
        kind: 'chat',
        platform_id: routing.platform_id,
        channel_type: routing.channel_type,
        thread_id: routing.thread_id,
        content: JSON.stringify({
          type: 'learning_feedback',
          text: feedback.text,
          learning_feedback: {
            activity_id: activityId,
            delivery: {
              kind: 'feedback',
              summary: feedback.summary,
              goal_ids: feedback.goalIds,
            },
          },
        }),
      });
      return ok(
        'Learning evidence, visible feedback, and feedback completion queued in order. End the turn without a final reply.',
      );
    }
    return ok('Learning evidence queued.');
  },
});

export const deliverLearningTurn = defineTool({
  name: 'deliver_learning_turn',
  description:
    'Deliver one exact learner-visible course reply together with its state transition. Use this for substantive teaching and for visible detour, return, or main-path navigation replies. The host validates state before sending, records channel acceptance, then commits state with one idempotent operation. This tool owns the complete visible reply; after it succeeds, end the turn without a final reply.',
  input: deliverLearningTurnInput,
  async handler(args) {
    const turnScan = scanTurnOutbound();
    if (learningCourseUpdateQueued(turnScan)) return err('A course plan update is already queued in this turn.');
    if (learningActivityAlreadyQueued(turnScan)) return err('A learning activity is already queued in this turn.');
    if (learningStateEventsQueued(turnScan).length > 0 || linkedLearningEvidenceQueued(turnScan)) {
      return err('A learning-state transition is already queued in this turn. End without chaining another one.');
    }
    if (args.event === 'advance_main_path' && !args.from_position?.trim()) {
      return err('advance_main_path requires from_position (copy main_path_position from <learning_context>).');
    }
    const { text: rawText, ...update } = args;
    const text = rawText.trim();
    if (!text) return err('text is required; no reply was queued.');
    const stateUpdate = normalizeVisibleStateUpdate(update);
    if (typeof stateUpdate === 'string') return err(stateUpdate);
    const routing = getSessionRouting();
    if (!routing.channel_type || !routing.platform_id) return err('current session has no channel routing');
    const messageId = newId('lt');
    writeMessageOut({
      id: messageId,
      in_reply_to: learningAnchor(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ type: 'learning_turn', text, learning_turn: { state_update: stateUpdate } }),
    });
    return ok(`Learning turn queued as one host-confirmed operation (id: ${messageId}). End without a final reply.`);
  },
});

export const updateLearningStateTool = defineTool({
  name: 'update_learning_state',
  description:
    'Compatibility path for feedback_delivered only. For teaching or visible navigation, use deliver_learning_turn so the reply and state transition share one host-confirmed operation.',
  input: z.object({
    event: z.enum(['feedback_delivered']),
    expected_episode_version: z.int().min(0).optional().describe(EPISODE_VERSION_DESCRIPTION),
    activity_id: z.string().regex(ACTIVITY_ID).optional(),
    delivery: z
      .object({
        kind: z.enum(DELIVERY_KINDS),
        summary: z.string().max(1000).describe(DELIVERY_SUMMARY_DESCRIPTION),
        goal_ids: z.array(z.string()).max(8),
      })
      .optional(),
    feedback_text: z
      .string()
      .min(1)
      .max(1200)
      .optional()
      .describe(
        'Required for feedback_delivered. Exact specific feedback delivered by this tool before the transition completes.',
      ),
  }),
  async handler(args) {
    const turnScan = scanTurnOutbound();
    if (learningCourseUpdateQueued(turnScan)) {
      return err(
        'A course plan update is already queued in this turn. End the turn without another learning-state transition.',
      );
    }
    if (learningActivityAlreadyQueued(turnScan)) {
      return err('A learning activity is already queued in this turn. End the turn without another state operation.');
    }
    const routing = getSessionRouting();
    if (!routing.channel_type || !routing.platform_id) return err('current session has no channel routing');
    const inReplyTo = learningAnchor();
    if (learningStateEventsQueued(turnScan).length > 0 || linkedLearningEvidenceQueued(turnScan)) {
      return err(
        'A learning-state transition is already queued in this turn. End the turn without chaining another one.',
      );
    }
    const feedbackText = args.feedback_text?.trim();
    if (!feedbackText) {
      return err(
        'feedback_delivered requires feedback_text. Retry this tool with the exact learner-visible feedback; do not send it as a final reply.',
      );
    }
    if (args.activity_id === undefined) {
      return err('feedback_delivered requires a valid activity_id');
    }
    writeMessageOut({
      id: newId('lf'),
      in_reply_to: inReplyTo,
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({
        type: 'learning_feedback',
        text: feedbackText,
        learning_feedback: {
          activity_id: args.activity_id,
          ...(args.expected_episode_version !== undefined
            ? { expected_episode_version: args.expected_episode_version }
            : {}),
          delivery: args.delivery,
        },
      }),
    });
    return ok('Visible feedback queued for host-confirmed completion. End the turn without a final reply.');
  },
});

const COURSE_ID = /^[A-Za-z0-9_.-]{1,64}$/;

export const updateLearningCourseTool = defineTool({
  name: 'update_learning_course',
  description:
    'Persist one optimistic update to a runtime-planned course. Use save_draft while discussing a purpose or incomplete plan; request_start and start for explicit initial activation; revise for a durable change inside the current stage; and transition_stage only when the learner explicitly wants a new phase, level, specialization, textbook, or wholesale route. A stage transition requires a complete new plan, stage identity, reason, and whether the prior stage was completed or redirected. Ordinary questions and detours must not rewrite the course. Pass expected_course_version from <learning_context>. A course update is mutually exclusive with activities, evidence, and episode-state operations in the same turn.',
  input: z.object({
    action: z.enum(COURSE_UPDATE_ACTIONS),
    expected_course_version: z.int().min(0),
    purpose: z.string().min(1).max(2000).optional(),
    outcomes: z
      .array(
        z.object({
          id: z.string().regex(COURSE_ID),
          description: z.string().min(1).max(1000),
        }),
      )
      .max(24)
      .optional(),
    main_path: z
      .array(
        z.object({
          id: z.string().regex(COURSE_ID),
          label: z.string().min(1).max(160),
          description: z.string().min(1).max(1000).optional(),
          concepts: z.array(z.string().min(1).max(160)).max(24).optional(),
        }),
      )
      .max(32)
      .optional(),
    learning_preferences: z.array(z.string().min(1).max(500)).max(24).optional(),
    revision_summary: z.string().min(1).max(1000).optional(),
    reason: z.string().min(1).max(1000).optional(),
    stage_id: z.string().regex(COURSE_ID).optional(),
    stage_title: z.string().min(1).max(160).optional(),
    prior_stage_outcome: z.enum(['completed', 'redirected']).optional(),
  }),
  async handler(args) {
    const { action } = args;
    const hasPlanPatch = [args.purpose, args.outcomes, args.main_path, args.learning_preferences].some(
      (field) => field !== undefined,
    );
    if ((action === 'save_draft' || action === 'revise') && !hasPlanPatch) {
      return err(`${action} requires at least one course plan field; no command was queued.`);
    }
    if (action === 'start' && hasPlanPatch) {
      return err('start cannot change the course plan; revise the proposal first, then request confirmation again.');
    }
    if (
      action === 'transition_stage' &&
      (args.purpose === undefined ||
        args.outcomes === undefined ||
        args.main_path === undefined ||
        args.stage_id === undefined ||
        args.stage_title === undefined ||
        args.prior_stage_outcome === undefined ||
        args.reason === undefined)
    ) {
      return err(
        'transition_stage requires a complete purpose, outcomes, main_path, stage_id, stage_title, prior_stage_outcome, and reason.',
      );
    }
    const turnScan = scanTurnOutbound();
    if (learningCourseUpdateQueued(turnScan)) {
      return err('A course plan update is already queued in this turn. End the turn without sending another one.');
    }
    if (
      learningActivityAlreadyQueued(turnScan) ||
      learningEvidenceQueued(turnScan) ||
      learningStateEventsQueued(turnScan).length > 0
    ) {
      return err(
        'This turn already queued a learning activity, evidence, or episode-state transition. Wait for a new learner turn before changing the course plan.',
      );
    }

    const routing = getSessionRouting();
    if (!routing.channel_type || !routing.platform_id) return err('current session has no channel routing');
    const inReplyTo = learningAnchor();

    writeMessageOut({
      id: newId('lccmd'),
      in_reply_to: inReplyTo,
      kind: 'learning_command',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ type: 'update_learning_course', update: args }),
    });

    if (action === 'request_start') {
      return ok(
        'Course proposal queued. Explicitly ask the learner whether they want to start the course, then end the turn without teaching or calling another learning tool.',
      );
    }
    if (action === 'start') {
      return ok(
        'Course start queued. End the turn without a final reply; the host will trigger the first lesson after accepting the transition.',
      );
    }
    if (action === 'revise') {
      return ok(
        'Course revision queued. Briefly tell the learner what changed; if the course is still awaiting_start_confirmation, explicitly ask whether to start the revised plan. End without teaching or calling another learning tool.',
      );
    }
    if (action === 'transition_stage') {
      return ok(
        'Course stage transition queued. Briefly tell the learner which prior stage was completed or redirected and name the new active stage. End without teaching or calling another learning tool.',
      );
    }
    return ok(
      'Course draft queued. Continue the planning discussion, but do not teach or call another learning tool in this turn.',
    );
  },
});

registerModuleTools('learning', 'learning', [
  sendLearningActivity,
  recordLearningEvent,
  deliverLearningTurn,
  updateLearningStateTool,
  updateLearningCourseTool,
]);
