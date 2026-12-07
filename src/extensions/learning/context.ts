import { notifyCourseChanged } from './course-events.js';
import { LEARNING_MOVES } from '../../shared/contracts/shared/learning-vocabulary.js';
import type { BeforeWakeHook, WakeTarget } from '../../shared/contracts/host-hooks.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getSession } from '../../shared/db/sessions.js';
import { notifyLearnerLectureInProgress } from './index.js';
import { learningHost } from './host-context.js';

import { log } from '../../shared/log.js';
import type { AgentGroup, Session } from '../../shared/types.js';
import { loadLearningDomainAdapter } from './adapter.js';
import { ensureLearningCourse, getEffectiveLearningAdapter, getLearningCourseStages } from './course.js';
import {
  ensureLearningFrontier,
  getActiveLearningActivity,
  getRecentLearningEvidence,
  learningCourseKey,
} from './store.js';
import type { LearningCourse, LearningCourseStage, LearningDomainAdapter } from './types.js';
import { pauseLearningAuto } from './handoff.js';

const START = '<learning_context>';
const END = '</learning_context>';

function take<T>(value: T[], limit: number): T[] {
  return value.slice(0, limit);
}

function boundedAdapter(adapter: LearningDomainAdapter): Record<string, unknown> {
  return {
    id: adapter.id,
    adapter_version: adapter.adapter_version,
    label: adapter.label,
    learner_profile: adapter.learner_profile,
    anchor_goal: adapter.anchor_goal,
    competence_model: take(adapter.competence_model, 12),
    goal_catalog: take(adapter.course_design?.outcomes ?? adapter.competence_model, 12),
    concept_graph: adapter.concept_graph,
    knowledge_types: take(adapter.knowledge_types, 12),
    misconception_library: take(adapter.misconception_library, 8),
    activity_generators: take(adapter.activity_generators, 12),
    representation_rules: take(adapter.representation_rules, 12),
    evidence_rules: take(adapter.evidence_rules, 12),
    epistemic_rules: take(adapter.epistemic_rules, 12),
    safety_boundaries: take(adapter.safety_boundaries, 12),
    course_design: adapter.course_design
      ? {
          outcomes: take(adapter.course_design.outcomes, 12),
          main_path: take(adapter.course_design.main_path, 12),
          navigation_rules: take(adapter.course_design.navigation_rules, 12),
          assessment_rules: take(adapter.course_design.assessment_rules, 12),
          formula_policy: adapter.course_design.formula_policy,
        }
      : undefined,
  };
}

export function renderLearningContextBlock(args: {
  adapter: LearningDomainAdapter;
  frontier: unknown;
  recentEvidence: unknown[];
  activeActivity?: unknown;
  course?: LearningCourse | null;
  courseStages?: LearningCourseStage[];
}): string {
  const stages = args.courseStages ?? [];
  const course = args.course
    ? {
        plan_mode: 'runtime',
        status: args.course.status,
        version: args.course.version,
        purpose: args.course.purpose,
        outcomes: args.course.outcomes,
        main_path: args.course.main_path,
        learning_preferences: args.course.learning_preferences,
        latest_revision_summary: args.course.latest_revision_summary,
        active_stage: stages.find((stage) => stage.status === 'active') ?? null,
        stage_history: take(stages, 12),
      }
    : {
        plan_mode: 'static',
        status: 'active',
        version: null,
      };
  const payload = {
    runtime: {
      course_lifecycle:
        args.course === null || args.course === undefined
          ? 'This static course is implicitly active. Course lifecycle does not replace curriculum navigation or the episode protocol.'
          : args.course.status === 'planning'
            ? 'The course is still being planned. Clarify and persist the learner purpose, outcomes, path, and preferences with update_learning_course(save_draft). Do not teach, send activities, record evidence, advance episode state, or imply that the course has begun.'
            : args.course.status === 'awaiting_start_confirmation'
              ? 'The proposed course is waiting for explicit learner confirmation. Discuss or revise it when requested. Call update_learning_course(start) only when the newest learner message clearly confirms starting; otherwise do not teach or use episode tools.'
              : 'The course is active. Follow the current runtime plan and the existing curriculum/episode protocols.',
      plan_changes:
        'An explicit learner instruction to durably change the course purpose, outcomes, path, emphasis, pacing, or learning preferences overrides an outstanding activity. Use update_learning_course(revise) with the current course version. An ordinary side question remains a detour and must not silently rewrite the plan.',
      stage_changes:
        'Use update_learning_course(transition_stage) only when the learner explicitly wants a new course phase, level, specialization, textbook, or wholesale route. Mark the prior stage completed only when the learner says it is complete; otherwise mark it redirected. A smaller emphasis, preference, or ordering change remains revise.',
      principle:
        'Serve the course outcomes and learner question. The curriculum path and episode protocol are durable constraints; pedagogical moves remain flexible and must never become a fixed lecture-then-quiz script.',
      pacing:
        'A learning turn is not automatically an exercise. Hard boundary: when the current learner message is only a broad start/continue request, give one substantive teaching segment and then wait or offer non-scored directions; do not call send_learning_activity unless that message explicitly asks to practise, take a quiz, or do retrieval review. After an answer, give feedback and consolidation, then stop. Even a requested drill or narrow remediation continues only after the learner sends the next turn. Free-form discussion must not be converted into a quiz.',
      evidence_boundary:
        'Content exposure is not learner evidence. Record only a learner response, performance, reflection, or explicit learner-directed frontier change.',
      moves: [...LEARNING_MOVES],
      interaction:
        'Only an active course may use the episode protocol. Episode phases are enforceable once active: ready may send at most one justified activity; awaiting_response must wait for or process the bound activity unless the learner explicitly revises the durable course plan; feedback_due must complete feedback before any later activity unless such a revision supersedes it. For a bound text/voice answer, record_learning_event queues evidence and exact feedback_text; the host changes feedback_due to ready only after delivery succeeds. For a button answer, update_learning_state(feedback_delivered) follows the same delivery-confirmed rule. End after either tool; never duplicate tool-owned feedback in final text or send a same-turn next activity. Use update_learning_state for other delivery and main-path/detour navigation without fabricating evidence.',
      navigation:
        'A learner side question is a detour, not failure. Answer it, connect it to the course outcomes when useful, and preserve the saved main_path_position so the learner can return. Do not silently replace the main path. A structured learning_navigation message is learner control rather than mastery evidence: follow its requested continue, re-explain, example, or practice intent exactly. Only practice authorizes an activity. The host attaches the next learner-visible handoff.',
      continuous_teaching:
        'bounded_auto is explicit and has at most three additional micro-lessons. An auto-advance turn still delivers one substantive segment, never an activity, and never infers understanding from delivery. A normal learner message, remediation request, example request, practice request, non-ready episode, or exhausted budget pauses it.',
      activity_quality:
        'Prefer self-explanation, causal chains, assumption checks, comparison, news interpretation, and transfer over recognition-only questions. Retrieval, spacing, and interleaving are cross-episode strategies, not reasons to issue another question immediately.',
      writing:
        'The learner is an adult who knows an example is a teaching model. Do not write defensive or preachy sentences: no caption, footer, or paragraph ending such as "教学假设", "仅为示意", "非实测", "不代表……", "不能说明……", or "这不是……", and no explanation of something the learner would not misread (for example "comparison counts are not milliseconds"). State a model premise once, affirmatively, when it is first introduced ("设每杯材料 2 元，租金 100 元"), then do not repeat it. Lead with what something is; do not open with "不是 X，而是 Y" or answer imagined objections. Write a limit only when leaving it out would lead the learner to a wrong conclusion, and write it as a concrete condition. Course outcomes or preferences that ask to state assumptions and boundaries name a skill the learner practises on real news, data, and investment cases, not a footer for every explanation. Answer a one-off learner question once; it does not become a standing disclaimer. A footer carries only a conclusion or a data source.',
      folding:
        'Fold the long parts of an explanation. Worked calculations, examples, and further reading go in <details><summary>what is inside</summary> ... </details>, closed by default; definitions, conclusions, and summary tables stay in the main text. Put each tag on its own line and leave a blank line between the summary and the body. A long quotation from a source goes in <blockquote expandable> as plain text with <br> between lines. Add the open attribute only to a block the learner should see unfolded.',
      visual_rule:
        'A widget screenshot is a passive representation. Every response must remain possible through Telegram buttons, text, or voice; never require a localhost link.',
    },
    course,
    adapter: boundedAdapter(args.adapter),
    frontier: args.frontier,
    active_activity: args.activeActivity ?? null,
    recent_evidence: args.recentEvidence,
  };
  return `${START}\n${JSON.stringify(payload, null, 2)}\n${END}`;
}

function learningContextBlock(session: Session, agentGroup: AgentGroup, target: WakeTarget): string | null {
  let adapter: LearningDomainAdapter | null;
  try {
    adapter = loadLearningDomainAdapter(agentGroup);
  } catch (err) {
    log.warn('learning-context: invalid domain adapter', { agentGroupId: agentGroup.id, err });
    return null;
  }
  if (!adapter) return null;

  const courseKey = learningCourseKey(session);
  const learnerKey = adapter.learner_key ?? 'owner';
  const course = ensureLearningCourse(courseKey, learnerKey, adapter);
  const effectiveAdapter = getEffectiveLearningAdapter(courseKey, learnerKey, adapter);
  const courseStages = course ? getLearningCourseStages(courseKey, learnerKey) : [];
  let autoAdvance = false;
  try {
    const content = JSON.parse(target.content) as Record<string, unknown>;
    autoAdvance = content.type === 'learning_auto_advance' || content.auto_advance === true;
  } catch {}
  if (!autoAdvance) {
    pauseLearningAuto(courseKey, learnerKey);
    learningHost.get().agent.settlePendingMessages(session.agent_group_id, session.id, {
      contentType: 'learning_auto_advance',
      exceptMessageId: target.messageId,
    });
  }
  const frontier = ensureLearningFrontier(courseKey, learnerKey, effectiveAdapter);
  const recentEvidence = getRecentLearningEvidence(courseKey, learnerKey);
  const activeActivity = getActiveLearningActivity(courseKey, learnerKey);
  return renderLearningContextBlock({
    adapter: effectiveAdapter,
    frontier,
    recentEvidence,
    activeActivity,
    course,
    courseStages,
  });
}

export const learningContextHook: BeforeWakeHook = {
  name: 'context',
  handle: (_entries, context) => {
    const { target } = context;
    if (!target) return undefined;
    const session = getSession(context.sessionId);
    const agentGroup = getAgentGroup(context.agentGroupId);
    if (!session || !agentGroup) return undefined;
    const block = learningContextBlock(session, agentGroup, target);
    if (block) notifyCourseChanged(agentGroup.id);
    if (block && context.reason === 'inbound') {
      try {
        notifyLearnerLectureInProgress(session, agentGroup, target.route, target.messageId);
      } catch (err) {
        log.warn('learning: composing notice failed (continuing wake)', { sessionId: session.id, err });
      }
    }
    return block ? [{ label: 'learning-context', text: block }] : undefined;
  },
};
