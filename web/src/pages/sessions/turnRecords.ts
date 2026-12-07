import type {
  TranscriptItemView,
  TranscriptPromptSectionView,
  TurnUsageRecordView,
} from '../../hooks/useSessionDetail';
import { transcriptItemIdentity } from '../../hooks/useSessionDetail';
import { parseRuntimeTimestamp } from '../../lib/format';

type Semantic = NonNullable<TranscriptItemView['semantic']>;
type SemanticOf<T extends Semantic['type']> = Extract<Semantic, { type: T }>;

export interface QuotaWindow {
  windowMinutes: number | null;
  usedPercent: number | null;
  resetsAt: string | null;
}

export interface RunConditions {
  model: string | null;
  reasoningEffort: string | null;
  cwd: string | null;
  date: string | null;
  timezone: string | null;
  approvalPolicy: string | null;
  sandboxType: string | null;
  networkAccess: boolean | null;
  collaborationMode: string | null;
  contextWindow: number | null;
  contextShare: number | null;
  quota: QuotaWindow[];
  shell: string | null;
  fileSystem: string | null;
  modelProvider: string | null;
  personality: string | null;
  approvalsReviewer: string | null;
}

export const COMPARED_CONDITIONS = [
  'model',
  'reasoningEffort',
  'cwd',
  'date',
  'timezone',
  'approvalPolicy',
  'sandboxType',
  'networkAccess',
  'collaborationMode',
  'contextWindow',
  'shell',
  'fileSystem',
  'modelProvider',
  'personality',
  'approvalsReviewer',
] as const satisfies ReadonlyArray<keyof RunConditions>;
export type ComparedCondition = (typeof COMPARED_CONDITIONS)[number];

export const THREAD_SETTING_CONDITIONS = ['modelProvider', 'personality', 'approvalsReviewer'] as const;

function last<T extends Semantic['type']>(items: TranscriptItemView[], type: T): SemanticOf<T> | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const semantic = items[index].semantic;
    if (semantic?.type === type) return semantic as SemanticOf<T>;
  }
  return null;
}

function lastItem<T extends Semantic['type']>(items: TranscriptItemView[], type: T): TranscriptItemView | null {
  for (let index = items.length - 1; index >= 0; index -= 1)
    if (items[index].semantic?.type === type) return items[index];
  return null;
}

function numberIn(record: Record<string, unknown> | null | undefined, keys: string[]): number | null {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function recordIn(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function quotaWindows(rateLimits: Record<string, unknown> | null, at: string | null): QuotaWindow[] {
  if (!rateLimits) return [];
  const base = at ? Date.parse(at) : Number.NaN;
  return ['primary', 'secondary'].flatMap((key) => {
    const window = recordIn(rateLimits[key]);
    if (!window) return [];
    const resetsAtSeconds = numberIn(window, ['resets_at']);
    const resetsIn = numberIn(window, ['resets_in_seconds']);
    const resetsAt =
      resetsAtSeconds !== null
        ? new Date(resetsAtSeconds * 1000).toISOString()
        : resetsIn !== null && Number.isFinite(base)
          ? new Date(base + resetsIn * 1000).toISOString()
          : null;
    return [
      {
        windowMinutes: numberIn(window, ['window_minutes']),
        usedPercent: numberIn(window, ['used_percent']),
        resetsAt,
      },
    ];
  });
}

export function runConditions(items: TranscriptItemView[]): RunConditions | null {
  const context = last(items, 'turn_context');
  const usage = lastItem(items, 'token_usage');
  const usageSemantic = usage?.semantic?.type === 'token_usage' ? usage.semantic : null;
  const started = last(items, 'turn_started');
  const environment = last(items, 'environment_context');
  const thread = last(items, 'thread_settings');
  if (!context && !usageSemantic && !environment && !thread && !started) return null;
  const contextWindow = usageSemantic?.modelContextWindow ?? started?.modelContextWindow ?? null;
  const lastInput = numberIn(usageSemantic?.lastUsage, ['input_tokens', 'inputTokens']);
  const sandbox = context?.sandboxPolicy ?? null;
  const network = sandbox?.network_access;
  return {
    model: context?.model ?? thread?.model ?? null,
    reasoningEffort: context?.reasoningEffort ?? thread?.reasoningEffort ?? null,
    cwd: context?.cwd ?? environment?.cwd ?? thread?.cwd ?? null,
    date: context?.currentDate ?? environment?.currentDate ?? null,
    timezone: context?.timezone ?? environment?.timezone ?? null,
    approvalPolicy: context?.approvalPolicy ?? thread?.approvalPolicy ?? null,
    sandboxType: typeof sandbox?.type === 'string' ? sandbox.type : null,
    networkAccess: typeof network === 'boolean' ? network : null,
    collaborationMode: context?.collaborationMode ?? started?.collaborationMode ?? thread?.collaborationMode ?? null,
    contextWindow,
    contextShare: lastInput !== null && contextWindow && contextWindow > 0 ? lastInput / contextWindow : null,
    quota: quotaWindows(usageSemantic?.rateLimits ?? null, usage?.timestamp ?? null),
    shell: environment?.shell ?? null,
    fileSystem: environment?.fileSystem ?? null,
    modelProvider: thread?.modelProvider ?? null,
    personality: thread?.personality ?? null,
    approvalsReviewer: thread?.approvalsReviewer ?? null,
  };
}

export function changedConditions(
  current: RunConditions,
  previous: RunConditions,
): Map<ComparedCondition, RunConditions[ComparedCondition]> {
  const changed = new Map<ComparedCondition, RunConditions[ComparedCondition]>();
  for (const field of COMPARED_CONDITIONS) {
    if (current[field] === null || previous[field] === null) continue;
    if (current[field] !== previous[field]) changed.set(field, previous[field]);
  }
  return changed;
}

export interface RuleSection {
  key: string;
  kind: TranscriptPromptSectionView['kind'];
  section: TranscriptPromptSectionView;
  chars: number;
}

export function ruleSections(items: TranscriptItemView[]): RuleSection[] | null {
  const records = items.flatMap((item) => (item.semantic?.type === 'prompt_context' ? [item.semantic] : []));
  if (records.length === 0) return null;
  const seen = new Map<string, number>();
  return records.flatMap((record) =>
    record.sections.map((section) => {
      const occurrence = seen.get(section.kind) ?? 0;
      seen.set(section.kind, occurrence + 1);
      return { key: `${section.kind}#${occurrence}`, kind: section.kind, section, chars: [...section.text].length };
    }),
  );
}

export interface UsageSplit {
  newInput: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;
  reasoning: number | null;
  total: number | null;
  costUsd: number | null;
  costEstimated: boolean;
  recordedAt: string | null;
}

function sum(values: Array<number | null>): number | null {
  if (values.length === 0 || values.every((value) => value === null)) return null;
  return values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

export function usageSplit(records: TurnUsageRecordView[]): UsageSplit | null {
  const rows = [...new Map(records.map((row) => [row.usageUuid, row])).values()];
  if (rows.length === 0) return null;
  const tokensIn = sum(rows.map((row) => row.tokensIn));
  const output = sum(rows.map((row) => row.tokensOut));
  return {
    newInput: rows.some((row) => row.newInputTokens === null && row.tokensIn !== null)
      ? null
      : sum(rows.map((row) => row.newInputTokens)),
    cacheRead: sum(rows.map((row) => row.cacheReadTokens)),
    cacheWrite: sum(rows.map((row) => row.cacheWriteTokens)),
    output,
    reasoning: sum(rows.map((row) => row.reasoningTokens)),
    total: tokensIn === null && output === null ? null : (tokensIn ?? 0) + (output ?? 0),
    costUsd: rows.every((row) => row.costUsd !== null) ? sum(rows.map((row) => row.costUsd)) : null,
    costEstimated: rows.some((row) => row.costEstimated),
    recordedAt: rows.at(-1)!.createdAt,
  };
}

export interface TurnRecordSnapshot {
  number: number;
  conditions: RunConditions | null;
}

export type PreviousTurn = { kind: 'turn'; turn: TurnRecordSnapshot } | null;

export interface TurnRecordsInput {
  conditions: RunConditions | null;
  rules: RuleSection[] | null;
  usage: UsageSplit | null;
  previous: PreviousTurn;
  items: TranscriptItemView[];
}

type ModelRequest = SemanticOf<'model_request'>;
type ModelShape = SemanticOf<'model_request_shape'>;

export interface RequestLine {
  time: string | null;
  model: string | null;
  messageCount: number;
  added: number | null;
  retried: boolean;
}

export interface ModelRequestSummary {
  source: string | null;
  systemText: string | null;
  systemBytes: number;
  systemDiffersAt: number | null;
  requestCount: number;
  toolNames: string[] | null;
  requests: RequestLine[];
}

export function isModelContentType(type: string | undefined): boolean {
  return type !== undefined && type.startsWith('model_') && type !== 'model_retry';
}

export function modelRequestSummary(items: TranscriptItemView[]): ModelRequestSummary | null {
  const shapes = new Map<string | null, ModelShape>();
  let firstShape: ModelShape | null = null;
  const requests: Array<{ item: TranscriptItemView; semantic: ModelRequest; retried: boolean }> = [];
  let retriedSinceRequest = false;
  let source: string | null = null;
  for (const item of items) {
    const semantic = item.semantic;
    if (!semantic) continue;
    if (isModelContentType(semantic.type)) source ??= item.source ?? null;
    if (semantic.type === 'model_request_shape') {
      shapes.set(semantic.shapeHash, semantic);
      firstShape ??= semantic;
    } else if (semantic.type === 'model_retry') {
      retriedSinceRequest = true;
    } else if (semantic.type === 'model_request') {
      requests.push({ item, semantic, retried: retriedSinceRequest });
      retriedSinceRequest = false;
    }
  }
  if (requests.length === 0 && !firstShape) return null;
  const shapeOf = (request: ModelRequest) => shapes.get(request.shapeHash) ?? firstShape;
  const baseline = (requests[0] && shapeOf(requests[0].semantic)) ?? firstShape;
  let differsAt: number | null = null;
  requests.forEach((request, index) => {
    const shape = shapeOf(request.semantic);
    if (differsAt === null && shape && baseline && shape.systemText !== baseline.systemText) differsAt = index + 1;
  });
  return {
    source,
    systemText: baseline?.systemText ?? null,
    systemBytes: baseline?.systemBytes ?? 0,
    systemDiffersAt: differsAt,
    requestCount: requests.length,
    toolNames: baseline?.toolNames ?? null,
    requests: requests.map(({ item, semantic, retried }) => ({
      time: item.timestamp,
      model: semantic.model,
      messageCount: semantic.messageCount,
      added: semantic.keep === null ? null : Math.max(0, semantic.messageCount - semantic.keep),
      retried,
    })),
  };
}

export function hasTurnRecords(input: TurnRecordsInput): boolean {
  return Boolean(input.conditions || input.rules || input.usage || modelRequestSummary(input.items));
}

export interface TraceTurnAnchor {
  id: string;
  timestamp: string;
  mergedInto?: string | null;
}

function instant(timestamp: string | null | undefined): number | null {
  if (!timestamp) return null;
  const at = parseRuntimeTimestamp(timestamp)?.getTime();
  return at === undefined || Number.isNaN(at) ? null : at;
}

export interface UnboundTraceSplit {
  byTurn: Map<string, TranscriptItemView[]>;
  remaining: TranscriptItemView[];
}

export function bindUnboundTrace(
  turns: readonly TraceTurnAnchor[],
  items: readonly TranscriptItemView[],
  hasEarlierTurns: boolean,
  owned: readonly TranscriptItemView[] = [],
): UnboundTraceSplit {
  const ownedIds = new Set(owned.map(transcriptItemIdentity));
  const anchors = turns
    .map((turn) => ({ turn, at: instant(turn.timestamp) }))
    .filter((entry): entry is { turn: TraceTurnAnchor; at: number } => entry.at !== null)
    .sort((a, b) => a.at - b.at);
  const loaded = new Set(turns.map((turn) => turn.id));
  const byTurn = new Map<string, TranscriptItemView[]>();
  const remaining: TranscriptItemView[] = [];
  for (const item of items) {
    if (ownedIds.has(transcriptItemIdentity(item))) continue;
    const at = instant(item.timestamp);
    if (at === null) {
      remaining.push(item);
      continue;
    }
    let owner: TraceTurnAnchor | null = null;
    for (let index = anchors.length - 1; index >= 0; index -= 1) {
      if (anchors[index].at <= at) {
        owner = anchors[index].turn;
        break;
      }
    }
    if (!owner) {
      if (!hasEarlierTurns) remaining.push(item);
      continue;
    }
    const target = owner.mergedInto && loaded.has(owner.mergedInto) ? owner.mergedInto : owner.id;
    const list = byTurn.get(target);
    if (list) list.push(item);
    else byTurn.set(target, [item]);
  }
  return { byTurn, remaining };
}

export function interleaveByTime(
  own: readonly TranscriptItemView[],
  placed: readonly TranscriptItemView[],
): TranscriptItemView[] {
  if (placed.length === 0) return [...own];
  const sorted = [...placed].sort((a, b) => (instant(a.timestamp) ?? 0) - (instant(b.timestamp) ?? 0));
  const result: TranscriptItemView[] = [];
  let next = 0;
  for (const item of own) {
    const at = instant(item.timestamp);
    if (at !== null) {
      while (next < sorted.length && (instant(sorted[next].timestamp) ?? 0) < at) result.push(sorted[next++]);
    }
    result.push(item);
  }
  result.push(...sorted.slice(next));
  return result;
}
