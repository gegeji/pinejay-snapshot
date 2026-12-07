import { scanForThreats } from '../../shared/security/threat-patterns.js';
import {
  SUGGESTION_CATEGORIES,
  type SuggestionCategory,
  type SuggestionEvidence,
  type SuggestionSkill,
} from './suggestions.js';

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug) && slug.length <= 128;
}

export const MAX_SUGGESTIONS_PER_RUN = 5;

export interface SuggestionCandidate {
  readonly category: SuggestionCategory;
  readonly body: string;
  readonly scope: string;
  readonly evidence: readonly SuggestionEvidence[];
  readonly targetId: string | null;
  readonly skill: SuggestionSkill | null;
}

export interface QuotedMessage {
  readonly text: string;
  readonly fromUser: boolean;
}

export type MessageLookup = (sessionId: string, seq: number) => QuotedMessage | null;

export type AdmissionRefusal =
  | 'run-limit'
  | 'invalid-category'
  | 'empty-body'
  | 'missing-evidence'
  | 'message-not-found'
  | 'quote-not-found'
  | 'preference-quote-not-from-user'
  | 'behavior-needs-user-quote'
  | 'skill-required'
  | 'skill-not-allowed'
  | 'invalid-skill'
  | 'target-required'
  | 'invalid-target'
  | 'threat';

export interface RefusedCandidate {
  readonly index: number;
  readonly candidate: SuggestionCandidate;
  readonly reason: AdmissionRefusal;
  readonly detail: string | null;
}

export interface AdmissionResult {
  readonly accepted: readonly SuggestionCandidate[];
  readonly refused: readonly RefusedCandidate[];
}

const NEEDS_EVIDENCE: ReadonlySet<SuggestionCategory> = new Set(['fact', 'preference', 'behavior']);

const NEEDS_TARGET: ReadonlySet<SuggestionCategory> = new Set(['skill_archive', 'curation']);

function threatIn(fields: ReadonlyArray<readonly [string, string]>): string | null {
  for (const [field, text] of fields) {
    const findings = scanForThreats(text, 'strict');
    if (findings.length > 0) return `${field}: ${findings[0]}`;
  }
  return null;
}

function checkSkill(skill: SuggestionSkill): string | null {
  if (!isValidSlug(skill.name)) return `name "${skill.name}" is not a valid skill slug`;
  if (!skill.description.trim() || /[\r\n]/.test(skill.description)) return 'description must be one non-empty line';
  if (!skill.body.trim()) return 'body is empty';
  return null;
}

function checkOne(
  candidate: SuggestionCandidate,
  lookup: MessageLookup,
  allowed: readonly SuggestionCategory[],
): [AdmissionRefusal, string | null] | null {
  if (!(allowed as readonly string[]).includes(candidate.category)) {
    return ['invalid-category', String(candidate.category)];
  }
  if (!candidate.body.trim()) return ['empty-body', null];

  if (candidate.category === 'procedure') {
    if (!candidate.skill) return ['skill-required', null];
    const problem = checkSkill(candidate.skill);
    if (problem) return ['invalid-skill', problem];
  } else if (candidate.skill) {
    return ['skill-not-allowed', candidate.category];
  }
  if (NEEDS_TARGET.has(candidate.category) && !candidate.targetId) return ['target-required', candidate.category];
  if (candidate.category === 'skill_archive' && !isValidSlug(candidate.targetId ?? '')) {
    return ['invalid-target', `skill name "${candidate.targetId}" is not a valid skill slug`];
  }

  if (NEEDS_EVIDENCE.has(candidate.category) && candidate.evidence.length === 0) {
    return ['missing-evidence', candidate.category];
  }
  let userQuotes = 0;
  for (const item of candidate.evidence) {
    const quote = item.quote.trim();
    const message = lookup(item.sessionId, item.messageSeq);
    if (!message) return ['message-not-found', `${item.sessionId}#${item.messageSeq}`];
    if (!quote || !message.text.includes(quote)) return ['quote-not-found', `${item.sessionId}#${item.messageSeq}`];
    if (message.fromUser) userQuotes += 1;
    else if (candidate.category === 'preference') {
      return ['preference-quote-not-from-user', `${item.sessionId}#${item.messageSeq}`];
    }
  }
  if (candidate.category === 'behavior' && userQuotes === 0) return ['behavior-needs-user-quote', null];

  const threat = threatIn([
    ['body', candidate.body],
    ['scope', candidate.scope],
    ...(candidate.skill
      ? ([
          ['skill name', candidate.skill.name],
          ['skill description', candidate.skill.description],
          ['skill body', candidate.skill.body],
        ] as const)
      : []),
  ]);
  if (threat) return ['threat', threat];
  return null;
}

export function admitSuggestions(
  candidates: readonly SuggestionCandidate[],
  lookup: MessageLookup,
  allowed: readonly SuggestionCategory[] = SUGGESTION_CATEGORIES,
): AdmissionResult {
  const accepted: SuggestionCandidate[] = [];
  const refused: RefusedCandidate[] = [];
  candidates.forEach((candidate, index) => {
    if (index >= MAX_SUGGESTIONS_PER_RUN) {
      refused.push({ index, candidate, reason: 'run-limit', detail: null });
      return;
    }
    const problem = checkOne(candidate, lookup, allowed);
    if (problem) refused.push({ index, candidate, reason: problem[0], detail: problem[1] });
    else accepted.push(candidate);
  });
  return { accepted, refused };
}
