import { classifyMcpToolFailure, issueKey } from '../../core/runtime-board/issue-signature.js';
import { issueEffectCopy } from '../../core/runtime-board/query-issues.js';
import { registeredEventKind } from '../../core/runtime-board/registered-event-kinds.js';
import type { RuntimeEventSeverity } from '../../shared/contracts/shared/runtime-event-kinds.js';
import type { EventView } from '../../core/runtime-board/types-v2.js';
import { opsAlertsHost } from './host-context.js';
import { ISSUES_PAGE_PATH, issueDeepLinkPath } from './issue-deep-link.js';
import { alertDecision, SUSTAINED_FAILURES, sdkClassification, type TierRow } from './alert-tiers.js';
import { noticeCopy } from '../../shared/notifications/notice-copy.js';

const MAX_LINES = 8;
export interface OpsAlertEventRow {
  id: string;
  kind: string;
  severity: string;
  occurred_at: string;
  created_at: string;
  agent_group_id: string | null;
  summary: string;
  detail_json: string;
}

export interface OpsAlertsState {
  watermark: string | null;
  suppressedUntil: Record<string, string>;
}

export interface OpsAlertAck {
  until: string;
  reason: string | null;
}

export interface OpsAlertNotice {
  headline: string;
  body: string[];
  viewUrl: string | null;
}

export interface OpsAlertEvaluation {
  text: string | null;
  notice: OpsAlertNotice | null;
  state: OpsAlertsState;
  groups: AlertGroup[];
}

export function initialOpsAlertsState(): OpsAlertsState {
  return { watermark: null, suppressedUntil: {} };
}

export interface AlertGroup {
  key: string;
  label: string;
  severity: 'error' | 'warn';
  agentGroupId: string | null;
  count: number;
  latestSummary: string;
  representative: OpsAlertEventRow;
  issueKeys: string[];
  cooldownMs: number;
  sustained: boolean;
}

function toIssueEvent(row: OpsAlertEventRow): EventView {
  let detail: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.detail_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  } catch {}
  return {
    id: row.id,
    kind: row.kind,
    severity: row.severity as RuntimeEventSeverity,
    occurredAt: row.occurred_at,
    agentGroupId: row.agent_group_id,
    sessionId: null,
    taskId: null,
    causationId: null,
    summary: row.summary,
    detail,
  };
}

export function computeIssueKey(row: OpsAlertEventRow): string {
  return issueKey(toIssueEvent(row));
}

function reviewFailureIdentity(row: OpsAlertEventRow): { label: string; agentGroupId: string | null } | null {
  if (row.kind !== 'agent.review-fork-failed') return null;
  try {
    const detail = JSON.parse(row.detail_json) as {
      errorMessage?: unknown;
      provider?: unknown;
      classification?: unknown;
    };
    const message = typeof detail.errorMessage === 'string' ? detail.errorMessage : '';
    const isAuth =
      detail.classification === 'auth' ||
      /not logged in|unauthori[sz]ed|invalid authentication|\b401\b|\/login/i.test(message);
    if (!isAuth) return null;
    const provider = typeof detail.provider === 'string' && detail.provider ? detail.provider : 'unknown-provider';
    return { label: `agent.review-fork-failed:${provider}:auth`, agentGroupId: null };
  } catch {
    return null;
  }
}

function effectiveKind(row: OpsAlertEventRow): string {
  const registered = registeredEventKind(row.kind)?.kind;
  if (registered?.issueSignature && registered.warnAlertCooldownMs !== undefined)
    return `${row.kind}:${computeIssueKey(row)}`;
  if (row.kind === 'agent.mcp-tool-error') {
    const detail = toIssueEvent(row).detail;
    const tool = typeof detail.tool === 'string' ? detail.tool : 'unknown';
    return `${row.kind}:${classifyMcpToolFailure(detail)}:${tool}`;
  }
  if (row.kind === 'observability.event-write-failed') {
    try {
      const detail = JSON.parse(row.detail_json) as { originalKind?: unknown };
      if (typeof detail.originalKind === 'string' && detail.originalKind) return detail.originalKind;
    } catch {}
    return row.kind;
  }
  if (row.kind === 'extension.service-start-failed') {
    try {
      const detail = JSON.parse(row.detail_json) as { componentId?: unknown; service?: unknown };
      return `${row.kind}:${String(detail.componentId ?? '')}/${String(detail.service ?? '')}`;
    } catch {
      return row.kind;
    }
  }
  if (row.kind === 'agent.sdk-error') {
    const classification = sdkClassification(tierRow(row));
    return classification ? `${row.kind}:${classification}` : row.kind;
  }
  return row.kind;
}

export function evaluateOpsAlerts(
  events: OpsAlertEventRow[],
  state: OpsAlertsState,
  now: Date,
  acks: ReadonlyMap<string, OpsAlertAck> = new Map(),
  recoveredEventIds: ReadonlySet<string> = new Set(),
  recentFailures: ReadonlyMap<string, number> = new Map(),
  agentName: (agentGroupId: string) => string | null = () => null,
): OpsAlertEvaluation {
  const nowIso = now.toISOString();

  if (state.watermark === null) {
    return { text: null, notice: null, state: { watermark: nowIso, suppressedUntil: {} }, groups: [] };
  }

  let watermark = state.watermark;
  const groups = new Map<string, AlertGroup>();

  for (const row of events) {
    if (row.created_at > watermark) watermark = row.created_at;
    if (recoveredEventIds.has(row.id)) continue;

    const decision = alertDecision(tierRow(row));
    if (decision.tier === 'never') continue;

    const rowIssueKey = computeIssueKey(row);
    const ack = acks.get(rowIssueKey);
    if (ack && Date.parse(ack.until) > now.getTime()) continue;

    const reviewIdentity = reviewFailureIdentity(row);
    const kindLabel = reviewIdentity?.label ?? effectiveKind(row);
    const groupedAgentId = reviewIdentity ? reviewIdentity.agentGroupId : row.agent_group_id;
    const key = `${kindLabel}:${groupedAgentId ?? '-'}`;

    const suppressedUntilAt = state.suppressedUntil[key];
    if (suppressedUntilAt && now.getTime() < new Date(suppressedUntilAt).getTime()) continue;

    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      existing.latestSummary = row.summary;
      existing.representative = row;
      if (!existing.issueKeys.includes(rowIssueKey)) existing.issueKeys.push(rowIssueKey);
      existing.cooldownMs = Math.min(existing.cooldownMs, decision.cooldownMs);
      existing.sustained = existing.sustained && decision.tier === 'sustained';
    } else {
      groups.set(key, {
        key,
        label: kindLabel,
        severity: row.severity === 'warn' ? 'warn' : 'error',
        agentGroupId: groupedAgentId,
        count: 1,
        latestSummary: row.summary,
        representative: row,
        issueKeys: [rowIssueKey],
        cooldownMs: decision.cooldownMs,
        sustained: decision.tier === 'sustained',
      });
    }
  }

  for (const [key, group] of groups) {
    if (!group.sustained) continue;
    const failures = Math.max(group.count, recentFailures.get(computeIssueKey(group.representative)) ?? 0);
    if (failures < SUSTAINED_FAILURES) groups.delete(key);
    else group.count = failures;
  }

  const suppressedUntil = { ...state.suppressedUntil };

  if (groups.size === 0) {
    return { text: null, notice: null, state: { watermark, suppressedUntil }, groups: [] };
  }

  const ordered = [...groups.values()].sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1;
    return b.count - a.count;
  });

  const shown = ordered.slice(0, MAX_LINES);
  const folded = ordered.length - shown.length;
  for (const g of shown) {
    suppressedUntil[g.key] = new Date(now.getTime() + g.cooldownMs).toISOString();
  }

  const notice = buildAlertNotice(shown, folded, agentName);
  const text = [notice.headline, ...notice.body].join('\n');
  return { text, notice, state: { watermark, suppressedUntil }, groups: shown };
}

function tierRow(row: OpsAlertEventRow): TierRow {
  return { kind: row.kind, severity: row.severity, detail: toIssueEvent(row).detail };
}

function panelOrigin(): string | null {
  return opsAlertsHost.get().runtimeBoard.publicOrigin.trim().replace(/\/+$/, '') || null;
}

function categoryOf(row: OpsAlertEventRow): string {
  const detail = toIssueEvent(row).detail;
  if (row.kind === 'agent.mcp-tool-error') {
    const category = classifyMcpToolFailure(detail);
    return category === 'input' || category === 'service' ? `mcp-tool-error:${category}` : 'mcp-tool-error';
  }
  if (row.kind === 'agent.sdk-error') {
    const classification = sdkClassification(tierRow(row));
    return classification === 'auth' || classification === 'quota' ? `sdk-error:${classification}` : 'sdk-error';
  }
  return row.kind;
}

type CategoryCopy = { headline: (who: string) => string; cause?: string; next?: string };

function categoryCopy(category: string, kind: string): CategoryCopy | undefined {
  const entries: Record<string, CategoryCopy> = noticeCopy.opsAlert.categories;
  if (Object.hasOwn(entries, category)) return entries[category];
  const byKind: Record<string, readonly [string, string, string]> = noticeCopy.opsAlert.kinds;
  const entry = Object.hasOwn(byKind, kind) ? byKind[kind] : undefined;
  return entry && { headline: (who) => entry[0].replace('{who}', who), cause: entry[1], next: entry[2] };
}

function describeGroup(group: AlertGroup, agentName: (agentGroupId: string) => string | null) {
  const copy = noticeCopy.opsAlert;
  const row = group.representative;
  const known = categoryCopy(categoryOf(row), row.kind);
  const name = group.agentGroupId ? agentName(group.agentGroupId) : null;
  const who = name ?? copy.fleet;
  const effect = known ? { impact: null, recommendation: null } : issueEffectCopy(toIssueEvent(row));
  const cause = known?.cause ?? effect.impact;
  const next = known?.next ?? effect.recommendation;
  const parts = [cause, group.count > 1 ? copy.repeated(group.count) : null].filter(Boolean).join('，');
  const sentences = [parts, next].filter(Boolean).map((part) => String(part).replace(/[。.\s]+$/, ''));
  const body = sentences.length ? `${sentences.join('。')}。` : copy.fallback.body;
  if (known) return { headline: known.headline(who), body, generic: false };
  return { headline: name ? copy.fallbackFor(name) : copy.fallback.headline, body, generic: !name };
}

function buildAlertNotice(
  shown: readonly AlertGroup[],
  folded: number,
  agentName: (agentGroupId: string) => string | null,
): OpsAlertNotice {
  const copy = noticeCopy.opsAlert;
  const origin = panelOrigin();
  if (shown.length === 1 && folded === 0) {
    const only = shown[0]!;
    const { headline, body } = describeGroup(only, agentName);
    return {
      headline,
      body: [body],
      viewUrl: origin ? `${origin}${issueDeepLinkPath(computeIssueKey(only.representative))}` : null,
    };
  }
  const total = shown.length + folded;
  const titles = new Map<string, { count: number; generic: boolean }>();
  for (const group of shown) {
    const { headline, generic } = describeGroup(group, agentName);
    const entry = titles.get(headline);
    if (entry) entry.count += 1;
    else titles.set(headline, { count: 1, generic });
  }
  const lines = [...titles].map(([title, { count, generic }], index) => {
    const text = count > 1 ? copy.backgroundProblems(count, generic ? null : title) : title;
    return `${index + 1}. ${text}`;
  });
  if (folded > 0) lines.push(copy.moreOnPage(folded));
  return {
    headline: copy.manyHeadline(total),
    body: lines,
    viewUrl: origin ? `${origin}${ISSUES_PAGE_PATH}` : null,
  };
}
