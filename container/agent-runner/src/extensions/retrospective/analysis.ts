import type { AgentProvider, ProviderErrorClassification, ProviderUsage } from '../../shared/providers/types.js';
import type { WindowMessage } from './conversation-window.js';

export const REVIEW_CATEGORIES = ['fact', 'preference', 'procedure', 'behavior'] as const;
export type ReviewCategory = (typeof REVIEW_CATEGORIES)[number];

export const DIAGNOSIS_KINDS = ['code', 'tool', 'instruction', 'knowledge'] as const;
export type DiagnosisKind = (typeof DIAGNOSIS_KINDS)[number];

export const MAX_SUGGESTIONS = 5;

export interface Diagnosis {
  readonly kind: DiagnosisKind;
  readonly summary: string;
}

export interface SuggestionEvidenceItem {
  readonly messageSeq: number;
  readonly quote: string;
}

export interface ProposedSuggestion {
  readonly category: ReviewCategory;
  readonly body: string;
  readonly scope: string;
  readonly evidence: readonly SuggestionEvidenceItem[];
  readonly supersedes: string | null;
  readonly skill: { readonly name: string; readonly description: string; readonly body: string } | null;
}

export interface RetrospectiveResult {
  readonly verdict: 'suggest' | 'no_change';
  readonly reason: string;
  readonly diagnosis: readonly Diagnosis[];
  readonly suggestions: readonly ProposedSuggestion[];
}

export interface ExistingEntry {
  readonly id: string;
  readonly category: string;
  readonly body: string;
  readonly status: string;
}

export interface AnalysisInput {
  readonly conversation: readonly WindowMessage[];
  readonly existing: readonly ExistingEntry[];
  readonly focus?: string;
}

export interface AnalysisOutput {
  readonly result: RetrospectiveResult;
  readonly usage?: ProviderUsage;
}

export class InvalidRetrospectiveResultError extends Error {
  readonly code = 'invalid_result';
  usage?: ProviderUsage;
}

export class RetrospectiveProviderError extends Error {
  readonly code = 'provider_error';

  constructor(
    message: string,
    readonly classification?: ProviderErrorClassification,
  ) {
    super(message);
  }
}

export const RETROSPECTIVE_PROMPT = `
You are the retrospective reviewer for one agent group. You do not talk to the
user and you do not call tools. You read the conversation in CONVERSATION and
return one JSON result.

Nothing you return takes effect by itself. Every suggestion is shown to the
user, who confirms or rejects it; a confirmed fact, preference or behavior
rule is then loaded into every future conversation of this group. A useless
suggestion costs the user's attention, and a wrong rule that gets confirmed
degrades every later reply. "no_change" is the expected result for most
conversations and is never a failure.

STEP 1 - DIAGNOSE FIRST.
For each thing that went wrong in the conversation, decide where the cause is:
- code: a bug in the agent's software or in NanoClaw itself.
- tool: a tool, integration or channel failed, was missing, or has a limit.
- instruction: an instruction the agent already follows is wrong, outdated or
  contradicts another one.
- knowledge: the agent lacked a fact it could not have known.
Record each cause in "diagnosis" as one plain sentence. Diagnosis is a report
for the developers. A rule cannot repair a broken tool, a bug or a wrong
instruction, so these causes never become suggestions.

STEP 2 - SUGGEST ONLY WHAT IS MISSING AND DURABLE.
Propose a suggestion only when the conversation shows that something lasting
is missing and will matter again in future conversations of this group.

Never propose situational corrections. A correction that only applies to this
conversation, this task or this one occasion ("this key is only for testing",
"use the other file this time") is handled in the conversation and is not a
suggestion. Do not generalise one correction into a rule that would apply
across unrelated situations.

Categories:
- fact: a correction of a lasting fact about the user's world (a name, a
  spelling, a relationship, an account). Quote the message that states it.
- preference: something the user explicitly said they want from now on.
  Every quote must be the user's own words. The scope is exactly as wide as
  the user said, never wider.
- procedure: a multi-step task workflow the agent completed successfully in
  this conversation and that will recur. Give "skill" with a lowercase slug
  "name" (letters, digits, hyphens), a one-line "description" and a markdown
  "body" with the steps. "body" of the suggestion summarises what the skill is
  for.
- behavior: a rule about how the agent should behave across conversations
  that you infer from the conversation. This is the riskiest category: use it
  only when the user's own words show the problem and no other category fits.
  Quote at least one user message, and say in "scope" exactly which situations
  the rule covers and which it does not.

EVIDENCE.
Each evidence item is {"messageSeq": <seq of a CONVERSATION message>, "quote":
<text>}. The quote must be copied character for character from the text of
that one message: a contiguous substring, not translated, not paraphrased, not
corrected, not joined across messages. A suggestion whose quote is not found
verbatim in the cited message is discarded.

EXISTING ENTRIES.
EXISTING_ENTRIES lists what this group already has: "active" entries are in
effect, "rejected" entries were declined by the user. Do not propose anything
that repeats or rephrases an existing entry. Do not propose a rejected entry
again in other words. When a new suggestion replaces an active entry, set
"supersedes" to that active entry's id; otherwise "supersedes" is null. Never
put a rejected id or an invented id in "supersedes".

OUTPUT.
- "verdict": "suggest" with 1 to ${MAX_SUGGESTIONS} suggestions, or "no_change" with an
  empty "suggestions" array. Diagnosis may be present with either verdict.
- "reason": one or two sentences explaining the verdict.
- Write "reason", "summary", "body" and "scope" in the language the user
  writes in.
- Every key is required. Use null for "supersedes" and "skill" when they do
  not apply; "skill" is non-null only for "procedure".
`.trim();

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: 'null' }] });
const stringObject = (keys: readonly string[]) => ({
  type: 'object',
  additionalProperties: false,
  required: [...keys],
  properties: Object.fromEntries(keys.map((key) => [key, { type: 'string' }])),
});

/**
 * Strict JSON Schema for the result. Codex constrains decoding to it; Claude
 * ignores it and returns fenced or bare JSON that parseRetrospectiveResult
 * checks against the same rules. Strict mode needs every key required and no
 * extra keys, so optional values are nullable instead of absent. The
 * suggestion count and the verdict/suggestions agreement are not expressible
 * in strict mode and are checked by the parser and the Host.
 */
export const RETROSPECTIVE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'reason', 'diagnosis', 'suggestions'],
  properties: {
    verdict: { type: 'string', enum: ['suggest', 'no_change'] },
    reason: { type: 'string' },
    diagnosis: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'summary'],
        properties: {
          kind: { type: 'string', enum: [...DIAGNOSIS_KINDS] },
          summary: { type: 'string' },
        },
      },
    },
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['category', 'body', 'scope', 'evidence', 'supersedes', 'skill'],
        properties: {
          category: { type: 'string', enum: [...REVIEW_CATEGORIES] },
          body: { type: 'string' },
          scope: { type: 'string' },
          evidence: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['messageSeq', 'quote'],
              properties: { messageSeq: { type: 'integer' }, quote: { type: 'string' } },
            },
          },
          supersedes: { type: ['string', 'null'] },
          skill: nullable(stringObject(['name', 'description', 'body'])),
        },
      },
    },
  },
};

const RESULT_FENCE = 'retrospective_result';

export function renderRetrospectivePrompt(input: AnalysisInput): string {
  return [
    RETROSPECTIVE_PROMPT,
    ...(input.focus ? ['', `The operator asked this review to focus on: ${input.focus}`] : []),
    '',
    `Return exactly one fenced block named ${RESULT_FENCE} containing the JSON result, and no prose outside it:`,
    '```' + RESULT_FENCE,
    '{"verdict":"no_change","reason":"...","diagnosis":[],"suggestions":[]}',
    '```',
    '',
    'EXISTING_ENTRIES:',
    JSON.stringify(input.existing),
    '',
    'CONVERSATION:',
    JSON.stringify(input.conversation),
  ].join('\n');
}

function fail(message: string): never {
  throw new InvalidRetrospectiveResultError(message);
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const unknown = Object.keys(obj).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) fail(`${what} has unknown key(s): ${unknown.join(', ')}`);
}

function nonEmptyString(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(`${what} must be a non-empty string`);
  return value.trim();
}

function parseDiagnosis(value: unknown, index: number): Diagnosis {
  const obj = asObject(value, `diagnosis[${index}]`);
  onlyKeys(obj, ['kind', 'summary'], `diagnosis[${index}]`);
  if (!(DIAGNOSIS_KINDS as readonly unknown[]).includes(obj.kind)) fail(`diagnosis[${index}].kind is invalid`);
  return { kind: obj.kind as DiagnosisKind, summary: nonEmptyString(obj.summary, `diagnosis[${index}].summary`) };
}

function parseEvidence(value: unknown, where: string): SuggestionEvidenceItem {
  const obj = asObject(value, where);
  onlyKeys(obj, ['messageSeq', 'quote'], where);
  if (typeof obj.messageSeq !== 'number' || !Number.isInteger(obj.messageSeq))
    fail(`${where}.messageSeq must be an integer`);
  if (typeof obj.quote !== 'string' || !obj.quote.trim()) fail(`${where}.quote must be a non-empty string`);
  return { messageSeq: obj.messageSeq, quote: obj.quote };
}

function parseSuggestion(value: unknown, index: number): ProposedSuggestion {
  const where = `suggestions[${index}]`;
  const obj = asObject(value, where);
  onlyKeys(obj, ['category', 'body', 'scope', 'evidence', 'supersedes', 'skill'], where);
  if (!(REVIEW_CATEGORIES as readonly unknown[]).includes(obj.category)) fail(`${where}.category is invalid`);
  if (typeof obj.scope !== 'string') fail(`${where}.scope must be a string`);
  if (!Array.isArray(obj.evidence)) fail(`${where}.evidence must be an array`);
  const supersedes = obj.supersedes ?? null;
  if (supersedes !== null && (typeof supersedes !== 'string' || !supersedes.trim())) {
    fail(`${where}.supersedes must be a non-empty string or null`);
  }
  let skill: ProposedSuggestion['skill'] = null;
  if (obj.skill !== null && obj.skill !== undefined) {
    const raw = asObject(obj.skill, `${where}.skill`);
    onlyKeys(raw, ['name', 'description', 'body'], `${where}.skill`);
    skill = {
      name: nonEmptyString(raw.name, `${where}.skill.name`),
      description: nonEmptyString(raw.description, `${where}.skill.description`),
      body: nonEmptyString(raw.body, `${where}.skill.body`),
    };
  }
  return {
    category: obj.category as ReviewCategory,
    body: nonEmptyString(obj.body, `${where}.body`),
    scope: obj.scope.trim(),
    evidence: obj.evidence.map((item, at) => parseEvidence(item, `${where}.evidence[${at}]`)),
    supersedes: supersedes === null ? null : (supersedes as string).trim(),
    skill,
  };
}

export function parseRetrospectiveResult(text: string): RetrospectiveResult {
  let matches = [...text.matchAll(/```retrospective_result\s*([\s\S]*?)\n[ \t]*```/g)];
  if (matches.length === 0) matches = [...text.matchAll(/```json[ \t]*\n([\s\S]*?)\n[ \t]*```/g)];
  const bare = matches.length === 0 && text.trim().startsWith('{');
  if (matches.length !== 1 && !bare) fail(`expected exactly one ${RESULT_FENCE} block`);
  let raw: unknown;
  try {
    raw = JSON.parse(bare ? text : matches[0][1]);
  } catch {
    fail('result is not valid JSON');
  }
  const obj = asObject(raw, 'result');
  onlyKeys(obj, ['verdict', 'reason', 'diagnosis', 'suggestions'], 'result');
  if (obj.verdict !== 'suggest' && obj.verdict !== 'no_change') fail('verdict must be suggest or no_change');
  const reason = nonEmptyString(obj.reason, 'reason');
  const diagnosisValues = obj.diagnosis ?? [];
  const suggestionValues = obj.verdict === 'no_change' ? (obj.suggestions ?? []) : obj.suggestions;
  if (!Array.isArray(diagnosisValues)) fail('diagnosis must be an array');
  if (!Array.isArray(suggestionValues)) fail('suggestions must be an array');
  if (obj.verdict === 'no_change' && suggestionValues.length > 0) fail('no_change cannot carry suggestions');
  if (obj.verdict === 'suggest' && suggestionValues.length === 0) fail('suggest requires at least one suggestion');
  return {
    verdict: obj.verdict,
    reason,
    diagnosis: diagnosisValues.map(parseDiagnosis),
    suggestions: suggestionValues.map(parseSuggestion),
  };
}

export async function runRetrospectiveAnalysis(args: {
  provider: AgentProvider;
  cwd: string;
  input: AnalysisInput;
  abortSignal: AbortSignal;
}): Promise<AnalysisOutput> {
  const query = args.provider.query({
    prompt: renderRetrospectivePrompt(args.input),
    cwd: args.cwd,
    executionProfile: 'review',
    outputSchema: RETROSPECTIVE_OUTPUT_SCHEMA,
    systemContext: {
      instructions: `You are an analysis-only conversation reviewer. Do not call tools. Return exactly one ${RESULT_FENCE} JSON result.`,
    },
  });

  const abort = (): void => query.abort();
  if (args.abortSignal.aborted) abort();
  else args.abortSignal.addEventListener('abort', abort, { once: true });

  let finalText = '';
  let usage: ProviderUsage | undefined;
  try {
    for await (const event of query.events) {
      if (event.type === 'result') {
        if (event.isError) throw new RetrospectiveProviderError(event.text ?? 'provider returned an error result');
        finalText = event.text ?? '';
        usage = event.usage;
        query.end();
      } else if (event.type === 'error') {
        if (event.retryInFlight) continue;
        throw new RetrospectiveProviderError(event.message, event.classification);
      }
    }
  } finally {
    args.abortSignal.removeEventListener('abort', abort);
  }

  if (args.abortSignal.aborted) throw args.abortSignal.reason ?? new Error('retrospective run aborted');
  try {
    if (!finalText.trim()) fail('provider returned empty terminal text');
    return { result: parseRetrospectiveResult(finalText), ...(usage ? { usage } : {}) };
  } catch (err) {
    if (err instanceof InvalidRetrospectiveResultError && usage) err.usage = usage;
    throw err;
  }
}
