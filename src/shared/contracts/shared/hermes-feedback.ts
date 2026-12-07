export const HERMES_FEEDBACK_KINDS = ['positive', 'negative', 'elaborate', 'free_text'] as const;

export type HermesFeedbackKind = (typeof HERMES_FEEDBACK_KINDS)[number];
