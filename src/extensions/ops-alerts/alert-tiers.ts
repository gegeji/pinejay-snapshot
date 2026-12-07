import { classifyMcpToolFailure } from '../../core/runtime-board/issue-signature.js';
import { registeredEventKind } from '../../core/runtime-board/registered-event-kinds.js';

const HOUR_MS = 3_600_000;

export type AlertTier = 'now' | 'sustained' | 'never';

export interface AlertDecision {
  tier: AlertTier;
  cooldownMs: number;
  rule: string;
}

export interface TierRow {
  kind: string;
  severity: string;
  detail: Record<string, unknown>;
}

export const SUSTAINED_FAILURES = 3;
export const SUSTAINED_WINDOW_MS = HOUR_MS;

export const DEFAULT_COOLDOWN_MS = 6 * HOUR_MS;

const PUSHED_WARNS: Record<string, number> = {
  'observability.event-write-failed': 24 * HOUR_MS,
  'agent.no-message-blocks': 24 * HOUR_MS,
  'agent.unknown-destination': 24 * HOUR_MS,
  'extension.service-start-failed': 24 * HOUR_MS,
  'storage.db-vacuum-skipped': 24 * HOUR_MS,
  'aggregator.silent-streak': 24 * HOUR_MS,
  'aggregator.error-streak': 6 * HOUR_MS,
};

export const BOARD_ONLY_WARNS = new Set([
  'agent.tool-outcome-unknown',
  'routing.dropped',
  'learning.preflight-rejected',
  'agent.mcp-tool-not-selected',
  'group-config.tool-mention-gap',
]);

const ERROR_COOLDOWNS: Record<string, number> = {
  'container.killed': 24 * HOUR_MS,
  'container.exited': 12 * HOUR_MS,
};

const TRANSIENT_SDK_CLASSES = new Set(['network', 'rate-limit', 'capacity']);

export function sdkClassification(row: TierRow): string | null {
  if (row.kind !== 'agent.sdk-error') return null;
  const value = row.detail.classification;
  return typeof value === 'string' && value ? value : null;
}

interface Rule {
  id: string;
  tier: AlertTier;
  matches(row: TierRow): boolean;
  cooldownMs?(row: TierRow): number;
}

const isWarn = (row: TierRow) => row.severity === 'warn';

export const ALERT_RULES: readonly Rule[] = [
  { id: 'delivery retry', tier: 'never', matches: (r) => r.kind === 'delivery.retry-scheduled' },
  { id: 'task outcome', tier: 'never', matches: (r) => r.kind === 'task.outcome' },
  {
    id: 'model error already retrying',
    tier: 'never',
    matches: (r) =>
      r.kind === 'agent.sdk-error' && r.detail.retryInFlight === true && sdkClassification(r) === 'network',
  },
  { id: 'recovery notice', tier: 'never', matches: (r) => isWarn(r) && /[.-]recovered$/.test(r.kind) },
  { id: 'board-only warn', tier: 'never', matches: (r) => isWarn(r) && BOARD_ONLY_WARNS.has(r.kind) },
  {
    id: 'rejected tool input',
    tier: 'sustained',
    matches: (r) => r.kind === 'agent.mcp-tool-error' && classifyMcpToolFailure(r.detail) === 'input',
  },
  {
    id: 'transient model error',
    tier: 'sustained',
    matches: (r) => TRANSIENT_SDK_CLASSES.has(sdkClassification(r) ?? ''),
  },
  { id: 'tool service failure', tier: 'now', matches: (r) => r.kind === 'agent.mcp-tool-error' },
  {
    id: 'pushed warn',
    tier: 'now',
    matches: (r) =>
      isWarn(r) && (r.kind in PUSHED_WARNS || registeredEventKind(r.kind)?.kind.warnAlertCooldownMs !== undefined),
    cooldownMs: (r) =>
      PUSHED_WARNS[r.kind] ?? registeredEventKind(r.kind)?.kind.warnAlertCooldownMs ?? DEFAULT_COOLDOWN_MS,
  },
  { id: 'other warn', tier: 'never', matches: isWarn },
  {
    id: 'error',
    tier: 'now',
    matches: () => true,
    cooldownMs: (r) => ERROR_COOLDOWNS[r.kind] ?? DEFAULT_COOLDOWN_MS,
  },
];

export function alertDecision(row: TierRow): AlertDecision {
  const rule = ALERT_RULES.find((entry) => entry.matches(row))!;
  return { tier: rule.tier, cooldownMs: rule.cooldownMs?.(row) ?? DEFAULT_COOLDOWN_MS, rule: rule.id };
}
