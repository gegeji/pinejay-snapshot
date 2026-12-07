export interface NormalizedHarnessPolicy {
  contextBudget: {
    softTokens: number;
    hardTokens: number;
    compression: 'manual' | 'structured' | 'provider-default';
  };
  verification: {
    mode: 'strict' | 'balanced' | 'off';
    triggers: string[];
  };
  recording: {
    mode: 'deterministic' | 'llm';
  };
}

const DEFAULT_TRIGGERS = ['current_info', 'proper_noun', 'user_correction', 'low_confidence_transliteration'];
const COMPRESSIONS = new Set(['manual', 'structured', 'provider-default']);
const VERIFICATION_MODES = new Set(['strict', 'balanced', 'off']);
const RECORDING_MODES = new Set(['deterministic', 'llm']);
const TRIGGER_LABELS: Record<string, string> = {
  current_info: 'current information',
  proper_noun: 'proper nouns',
  user_correction: 'user correction',
  low_confidence_transliteration: 'low-confidence transliteration',
};

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function enumValue<T extends string>(allowed: Set<string>, value: unknown, fallback: T): T {
  return typeof value === 'string' && allowed.has(value) ? (value as T) : fallback;
}

function stringArray(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : fallback;
}

export function normalizeHarnessPolicy(input: unknown): NormalizedHarnessPolicy {
  const record = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const contextBudget =
    typeof record.contextBudget === 'object' && record.contextBudget !== null
      ? (record.contextBudget as Record<string, unknown>)
      : {};
  const verification =
    typeof record.verification === 'object' && record.verification !== null
      ? (record.verification as Record<string, unknown>)
      : {};
  const recording =
    typeof record.recording === 'object' && record.recording !== null
      ? (record.recording as Record<string, unknown>)
      : {};

  return {
    contextBudget: {
      softTokens: finiteNumber(contextBudget.softTokens, 8000),
      hardTokens: finiteNumber(contextBudget.hardTokens, 24000),
      compression: enumValue(COMPRESSIONS, contextBudget.compression, 'provider-default'),
    },
    verification: {
      mode: enumValue(VERIFICATION_MODES, verification.mode, 'balanced'),
      triggers: stringArray(verification.triggers, DEFAULT_TRIGGERS),
    },
    recording: {
      mode: enumValue(RECORDING_MODES, recording.mode, 'llm'),
    },
  };
}

export function buildVerificationInstructions(policy: NormalizedHarnessPolicy): string {
  if (policy.verification.mode === 'off') return '';

  const triggerList = policy.verification.triggers.map((trigger) => TRIGGER_LABELS[trigger] ?? trigger).join(', ');
  const confidenceRule =
    policy.verification.mode === 'strict'
      ? 'Do not make a confident factual claim until you have checked available tools or explicitly stated uncertainty.'
      : 'When evidence is thin, state uncertainty before giving an inference.';

  return [
    'Verification policy:',
    confidenceRule,
    `Triggers: ${triggerList}.`,
    'Triggers include user correction, current information, proper nouns, and low-confidence transliteration.',
    'If quoted context is unavailable, say that the quote was unavailable instead of guessing what it was.',
  ].join('\n');
}
