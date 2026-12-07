import {
  LEARNING_ACTIVITY_REASONS,
  LEARNING_CONTINUATION_POLICIES,
  LEARNING_COURSE_UPDATE_ACTIONS,
  LEARNING_DELIVERY_KINDS,
  LEARNING_MOVES,
  LEARNING_RESPONSE_KINDS,
} from '../../shared/contracts/shared/learning-vocabulary.js';

export type LearningMove = (typeof LEARNING_MOVES)[number];

export const LEARNING_EPISODE_PHASES = ['ready', 'awaiting_response', 'feedback_due'] as const;
export type LearningEpisodePhase = (typeof LEARNING_EPISODE_PHASES)[number];

export type LearningActivityReason = (typeof LEARNING_ACTIVITY_REASONS)[number];

export type LearningContinuationPolicy = (typeof LEARNING_CONTINUATION_POLICIES)[number];

export const LEARNING_CONTINUATION_MODES = ['manual', 'bounded_auto'] as const;
export type LearningContinuationMode = (typeof LEARNING_CONTINUATION_MODES)[number];

export const LEARNING_COURSE_STATUSES = ['planning', 'awaiting_start_confirmation', 'active'] as const;
export type LearningCourseStatus = (typeof LEARNING_COURSE_STATUSES)[number];

export const LEARNING_COURSE_ACTIONS = ['created', ...LEARNING_COURSE_UPDATE_ACTIONS] as const;
export type LearningCourseAction = (typeof LEARNING_COURSE_ACTIONS)[number];

export const LEARNING_COURSE_STAGE_STATUSES = ['active', 'completed', 'redirected'] as const;
export type LearningCourseStageStatus = (typeof LEARNING_COURSE_STAGE_STATUSES)[number];

export const LEARNING_COURSE_STAGE_ENTRY_KINDS = ['initial', 'progression', 'redirection', 'legacy_import'] as const;
export type LearningCourseStageEntryKind = (typeof LEARNING_COURSE_STAGE_ENTRY_KINDS)[number];

export interface LearningCourseOutcome extends Record<string, unknown> {
  id: string;
  description: string;
}

export interface LearningCoursePathEntry extends Record<string, unknown> {
  id: string;
  label: string;
  description?: string;
  concepts?: string[];
}

export interface LearningCourse {
  course_key: string;
  learner_key: string;
  status: LearningCourseStatus;
  version: number;
  purpose: string;
  outcomes: LearningCourseOutcome[];
  main_path: LearningCoursePathEntry[];
  learning_preferences: string[];
  latest_revision_summary: string;
  created_at: string;
  updated_at: string;
}

export interface LearningCourseRevision {
  id: string;
  operation_id: string;
  course_key: string;
  learner_key: string;
  course_version: number;
  action: LearningCourseAction;
  actor_user_id: string | null;
  from_status: LearningCourseStatus | null;
  to_status: LearningCourseStatus;
  reason: string | null;
  snapshot: LearningCourse;
  created_at: string;
}

export interface LearningCourseStage {
  id: string;
  course_key: string;
  learner_key: string;
  stage_key: string;
  ordinal: number;
  title: string;
  status: LearningCourseStageStatus;
  entry_kind: LearningCourseStageEntryKind;
  exit_kind: Exclude<LearningCourseStageStatus, 'active'> | null;
  predecessor_stage_id: string | null;
  course_version: number;
  purpose: string;
  outcomes: LearningCourseOutcome[];
  main_path: LearningCoursePathEntry[];
  learning_preferences: string[];
  transition_reason: string | null;
  started_at: string;
  ended_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface LearningCourseUpdateInput {
  action: Exclude<LearningCourseAction, 'created'>;
  expected_course_version: number;
  purpose?: string;
  outcomes?: LearningCourseOutcome[];
  main_path?: LearningCoursePathEntry[];
  learning_preferences?: string[];
  revision_summary?: string;
  reason?: string;
  stage_id?: string;
  stage_title?: string;
  prior_stage_outcome?: 'completed' | 'redirected';
}

export interface ApplyLearningCourseUpdateResult {
  applied: boolean;
  course: LearningCourse;
  revision: LearningCourseRevision;
}

export const LEARNING_HANDOFF_ACTIONS = [
  'continue',
  'reexplain',
  'example',
  'practice',
  'enable_auto',
  'pause_auto',
] as const;
export type LearningHandoffActionKey = (typeof LEARNING_HANDOFF_ACTIONS)[number];

export interface LearningDetour {
  id: string;
  question: string;
  return_anchor: string;
  related_concepts: string[];
  entered_at: string;
}

export interface LearningDelivery {
  kind: (typeof LEARNING_DELIVERY_KINDS)[number];
  summary: string;
  goal_ids: string[];
  delivered_at: string;
}

export interface LearningFrontierPatch {
  anchor_goal?: string;
  active_question?: string;
  active_concepts?: string[];
  prerequisite_gaps?: string[];
  open_inquiries?: string[];
  evidence_summary?: unknown[];
  review_due?: unknown[];
  next_move_candidates?: LearningMove[];
  main_path_position?: string;
  focus_outcomes?: string[];
  detour_stack?: LearningDetour[];
  last_delivery?: LearningDelivery | null;
}

export type LearningEvidenceFrontierPatch = Pick<
  LearningFrontierPatch,
  | 'active_question'
  | 'active_concepts'
  | 'prerequisite_gaps'
  | 'open_inquiries'
  | 'evidence_summary'
  | 'review_due'
  | 'next_move_candidates'
>;

export interface LearningFrontier extends Required<LearningFrontierPatch> {
  course_key: string;
  learner_key: string;
  adapter_id: string;
  adapter_version: string;
  version: number;
  episode_phase: LearningEpisodePhase;
  episode_version: number;
  active_activity_id: string | null;
  consecutive_activity_count: number;
  continuation_mode: LearningContinuationMode;
  auto_remaining: number;
  created_at: string;
  updated_at: string;
}

export interface LearningDomainAdapter {
  schema_version: 1;
  id: string;
  adapter_version: string;
  label: string;
  course_plan_mode?: 'static' | 'runtime';
  learner_key?: string;
  learner_profile: Record<string, unknown>;
  anchor_goal: string;
  competence_model: unknown[];
  concept_graph: Record<string, unknown>;
  knowledge_types: string[];
  misconception_library: unknown[];
  activity_generators: unknown[];
  representation_rules: string[];
  evidence_rules: string[];
  epistemic_rules: string[];
  safety_boundaries: string[];
  course_design?: {
    outcomes: Array<Record<string, unknown>>;
    main_path: Array<Record<string, unknown>>;
    navigation_rules: string[];
    assessment_rules: string[];
    formula_policy?: string;
  };
  initial_frontier?: LearningFrontierPatch;
}

export interface LearningActionManifest {
  key: string;
  label: string;
  selected_label?: string;
  value?: unknown;
  evidence_key?: string;
}

export interface LearningActivityManifest {
  schema: 'nanoclaw.learning-ui.v1';
  activity_id: string;
  frontier_version: number;
  move: LearningMove;
  goal_ids: string[];
  activity_reason: LearningActivityReason;
  continuation_policy: LearningContinuationPolicy;
  target_concepts: string[];
  title: string;
  prompt: string;
  response_kind: (typeof LEARNING_RESPONSE_KINDS)[number];
  actions: LearningActionManifest[];
  accessibility_summary?: string;
}

export interface PreparedLearningActivity {
  activityId: string;
  text: string;
  inlineKeyboard: Array<Array<{ text: string; callback_data: string }>>;
  forceReply: boolean;
}

export interface PreparedLearningHandoff {
  handoffId: string;
  inlineKeyboard: Array<Array<{ text: string; callback_data: string }>>;
  continuationMode: LearningContinuationMode;
  autoRemaining: number;
  scheduleAuto: boolean;
}

export interface LearningEvidenceInput {
  move: LearningMove;
  activity_id?: string;
  concept_id?: string;
  evidence_key?: string;
  response: unknown;
  correctness?: boolean | null;
  confidence?: number | null;
  frontier_patch?: LearningEvidenceFrontierPatch;
}

export interface LearningStateUpdateInput {
  event: 'teaching_delivered' | 'enter_detour' | 'return_to_main' | 'advance_main_path' | 'feedback_delivered';
  expected_episode_version?: number;
  activity_id?: string;
  main_path_position?: string;
  from_position?: string;
  focus_outcomes?: string[];
  detour_question?: string;
  related_concepts?: string[];
  delivery?: Omit<LearningDelivery, 'delivered_at'>;
}
