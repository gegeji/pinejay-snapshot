export const LEARNING_MOVES = [
  'orient',
  'diagnose',
  'explain',
  'model',
  'predict',
  'retrieve',
  'compare',
  'practice',
  'self_explain',
  'transfer',
  'reflect',
  'review',
] as const;

export const LEARNING_RESPONSE_KINDS = [
  'single_choice',
  'prediction',
  'confidence',
  'reveal',
  'text_reply',
  'voice_reply',
] as const;

export const LEARNING_ACTIVITY_REASONS = [
  'learner_request',
  'diagnostic',
  'spaced_review',
  'transfer',
  'narrow_remediation',
] as const;

export const LEARNING_CONTINUATION_POLICIES = ['stop_after_feedback', 'learner_requested_drill'] as const;

export const LEARNING_COURSE_UPDATE_ACTIONS = [
  'save_draft',
  'request_start',
  'start',
  'revise',
  'transition_stage',
] as const;

export const LEARNING_DELIVERY_KINDS = [
  'teaching',
  'worked_example',
  'news_case',
  'discussion',
  'feedback',
  'reflection',
] as const;
