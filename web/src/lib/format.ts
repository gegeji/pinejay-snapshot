import { message, type MessageRef } from '../../../src/shared/i18n/messages';
import { renderDefaultMessage } from '../i18n';
import type { SeverityLevel } from '../components/ui/Severity';
import type { IssueState } from '../types-events';
import type { SupportedLocale } from '../../../src/shared/i18n/messages';

const SQLITE_UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/;

export function issueStateLabel(
  state: IssueState,
  m: (reference: MessageRef) => string = renderDefaultMessage,
): string {
  const labels: Record<IssueState, MessageRef> = {
    firing: message('sessions.issueState.firing', {}),
    silenced: message('sessions.issueState.silenced', {}),
    resolved: message('sessions.issueState.resolved', {}),
    expired: message('sessions.issueState.expired', {}),
    routine: message('sessions.issueState.routine', {}),
  };
  return labels[state] ? m(labels[state]) : state;
}

export type GroupCategory = 'admin' | 'book-qa' | 'general-qa' | 'teaching';

export function groupCategoryLabel(
  category: GroupCategory,
  m: (reference: MessageRef) => string = renderDefaultMessage,
): string {
  switch (category) {
    case 'general-qa':
      return m(message('groups.category.generalQa', {}));
    case 'book-qa':
      return m(message('groups.category.bookQa', {}));
    case 'teaching':
      return m(message('groups.category.teaching', {}));
    case 'admin':
    default:
      return m(message('groups.category.admin', {}));
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function remainingDaysLabel(
  untilIso: string,
  now: number = Date.now(),
  m: (reference: MessageRef) => string = renderDefaultMessage,
): string {
  const remainingMs = Date.parse(untilIso) - now;
  if (remainingMs <= 0) return m(message('groups.silenceExpiredSoon', {}));
  const days = Math.ceil(remainingMs / DAY_MS);
  return days <= 1 ? m(message('groups.silenceLessThanDay', {})) : m(message('groups.silenceAboutDays', { days }));
}

export function parseRuntimeTimestamp(value: string | number | Date | null | undefined): Date | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    const copy = new Date(value.getTime());
    return Number.isNaN(copy.getTime()) ? null : copy;
  }

  let millis: number;
  if (typeof value === 'number') {
    millis = Math.abs(value) < 100_000_000_000 ? value * 1000 : value;
  } else {
    const normalized = SQLITE_UTC_TIMESTAMP_RE.test(value) ? `${value.replace(' ', 'T')}Z` : value;
    millis = Date.parse(normalized);
  }
  if (!Number.isFinite(millis)) return null;
  const parsed = new Date(millis);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function formatAbsoluteCN(iso: string | null | undefined): string {
  return formatAbsoluteTime(iso, 'zh-CN');
}

export function formatAbsoluteTime(iso: string | null | undefined, locale: SupportedLocale): string {
  if (!iso) return '—';
  const d = parseRuntimeTimestamp(iso);
  return d ? d.toLocaleString(locale, { hour12: false }) : iso;
}

export function formatRelativeTimeCN(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return '—';
  const date = parseRuntimeTimestamp(iso);
  if (!date) return iso;
  const elapsedMs = Math.max(0, nowMs - date.getTime());
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

export function formatShortDateCN(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = parseRuntimeTimestamp(iso);
  if (!date) return iso;
  const part = (value: number) => String(value).padStart(2, '0');
  return `${part(date.getMonth() + 1)}-${part(date.getDate())}`;
}

export function formatShortDate(iso: string | null | undefined, locale: SupportedLocale): string {
  if (locale === 'zh-CN') return formatShortDateCN(iso);
  if (!iso) return '—';
  const date = parseRuntimeTimestamp(iso);
  return date ? date.toLocaleDateString(locale, { month: 'short', day: 'numeric' }) : iso;
}

export function formatClockTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = parseRuntimeTimestamp(iso);
  if (!date) return iso;
  const part = (value: number) => String(value).padStart(2, '0');
  return `${part(date.getHours())}:${part(date.getMinutes())}`;
}

export function formatShortDateTime(
  iso: string | null | undefined,
  locale: SupportedLocale,
  withSeconds = false,
): string {
  const date = parseRuntimeTimestamp(iso);
  if (!iso || !date) return iso || '—';
  const seconds = withSeconds ? `:${String(date.getSeconds()).padStart(2, '0')}` : '';
  return `${formatShortDate(iso, locale)} ${formatClockTime(iso)}${seconds}`;
}

export function formatDayTime(iso: string | null | undefined, now: Date, locale: SupportedLocale): string {
  const date = parseRuntimeTimestamp(iso);
  if (!iso || !date) return iso || '—';
  const diffDays = Math.round((startOfLocalDay(now) - startOfLocalDay(date)) / 86_400_000);
  if (diffDays >= 0 && diffDays <= 1) {
    const day = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(-diffDays, 'day');
    return `${day} ${formatClockTime(iso)}`;
  }
  const part = (n: number) => String(n).padStart(2, '0');
  const md = `${part(date.getMonth() + 1)}-${part(date.getDate())}`;
  return date.getFullYear() === now.getFullYear() ? md : `${date.getFullYear()}-${md}`;
}

export function formatLocalDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function formatFullDateTime(iso: string | null | undefined): string {
  const date = parseRuntimeTimestamp(iso);
  if (!iso || !date) return iso || '—';
  return `${formatLocalDate(date)} ${formatClockTime(iso)}:${String(date.getSeconds()).padStart(2, '0')}`;
}

function startOfLocalDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function relativeCalendarDayLabel(
  iso: string | null | undefined,
  now: Date = new Date(),
  locale: string = 'zh-CN',
): string {
  if (!iso) return '';
  const d = parseRuntimeTimestamp(iso);
  if (!d) return iso;
  const diffDays = Math.round((startOfLocalDay(now) - startOfLocalDay(d)) / 86_400_000);
  if (diffDays <= 0) return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(0, 'day');
  if (diffDays < 7) return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(-diffDays, 'day');
  return formatLocalDate(d);
}

export function formatWhen(
  iso: string | null | undefined,
  now: Date = new Date(),
  locale: SupportedLocale = 'zh-CN',
): string {
  if (!iso) return '—';
  const d = parseRuntimeTimestamp(iso);
  if (!d) return iso;
  const hhmm = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return hhmm;
  const ageMs = now.getTime() - d.getTime();
  if (ageMs >= 0 && ageMs < 7 * 24 * 60 * 60 * 1000) {
    const weekday = d.toLocaleDateString(locale, { weekday: 'short' });
    return `${weekday} ${hhmm}`;
  }
  if (locale !== 'zh-CN') {
    const day = d.toLocaleDateString(locale, {
      year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric',
      month: 'short',
      day: 'numeric',
    });
    return `${day} ${hhmm}`;
  }
  const md = d.toLocaleDateString(locale, { month: '2-digit', day: '2-digit' });
  if (d.getFullYear() === now.getFullYear()) return `${md} ${hhmm}`;
  return `${d.getFullYear()}-${md} ${hhmm}`;
}

export function formatShanghaiDateTime(iso: string, locale: SupportedLocale = 'zh-CN'): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(iso));
}

export function formatCompactNumber(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return '—';
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(n);
}

export function formatExactNumber(n: number | null | undefined, locale: SupportedLocale = 'en'): string {
  if (n == null || Number.isNaN(n)) return '—';
  return n.toLocaleString(locale);
}

export function formatCost(
  usd: number | null | undefined,
  estimated = false,
  m: (reference: MessageRef) => string = renderDefaultMessage,
): string {
  if (usd == null || Number.isNaN(usd)) return '—';
  const decimals = Math.abs(usd) > 0 && Math.abs(usd) < 1 ? 4 : 2;
  const body = `$${usd.toFixed(decimals)}`;
  return estimated ? m(message('common.costAbout', { amount: body })) : body;
}

export function studyTimeLabel(
  minutes: number | null | undefined,
  m: (reference: MessageRef) => string = renderDefaultMessage,
): string {
  if (minutes == null) return m(message('courses.ui.notRecorded', {}));
  if (minutes <= 0) return m(message('courses.ui.studyNone', {}));
  if (minutes < 60) return m(message('courses.ui.studyMinutes', { n: Math.max(1, Math.round(minutes)) }));
  return m(message('courses.ui.studyHours', { n: Math.round(minutes / 6) / 10 }));
}

export function healthStatusText(status: string, m: (reference: MessageRef) => string = renderDefaultMessage): string {
  switch (status) {
    case 'running':
      return m(message('groups.detail.sessionHealth.running', {}));
    case 'idle':
      return m(message('groups.detail.sessionHealth.idle', {}));
    case 'stuck':
      return m(message('groups.detail.sessionHealth.stuck', {}));
    case 'error':
      return m(message('groups.detail.sessionHealth.error', {}));
    case 'dormant':
      return m(message('groups.detail.sessionHealth.dormant', {}));
    default:
      return status;
  }
}

export function taskStatusText(status: string): string {
  switch (status) {
    case 'completed':
      return '完成';
    case 'failed':
      return '失败';
    case 'paused':
      return '暂停';
    case 'processing':
      return '运行中';
    case 'pending':
      return '待运行';
    default:
      return status;
  }
}

export function severityText(severity: string, m: (reference: MessageRef) => string = renderDefaultMessage): string {
  switch (severity) {
    case 'critical':
      return m(message('sessions.severity.critical', {}));
    case 'error':
      return m(message('sessions.severity.error', {}));
    case 'warn':
      return m(message('sessions.severity.warn', {}));
    case 'info':
      return m(message('sessions.severity.info', {}));
    default:
      return severity;
  }
}

export function readableKind(kind: string, m: (reference: MessageRef) => string = renderDefaultMessage): string {
  const parts = readableKindParts(kind, m);
  return parts ? m({ key: 'runtimeKinds.joined', params: parts }) : kind;
}

export function readableKindParts(
  kind: string,
  m: (reference: MessageRef) => string = renderDefaultMessage,
): { scope: string; action: string } | null {
  const [scope, action] = kind.split('.');
  const scopeMap: Record<string, MessageRef> = {
    nmem: message('runtimeKinds.scope.nmem', {}),
    weather: message('runtimeKinds.scope.weather', {}),
    learning: message('runtimeKinds.scope.learning', {}),
    session: message('runtimeKinds.scope.session', {}),
    widget: message('runtimeKinds.scope.widget', {}),
    storage: message('runtimeKinds.scope.storage', {}),
    feed: message('runtimeKinds.scope.feed', {}),
    email: message('runtimeKinds.scope.email', {}),
    soul: message('runtimeKinds.scope.soul', {}),
    hermes: message('runtimeKinds.scope.hermes', {}),
    wiki: message('runtimeKinds.scope.wiki', {}),
    capability: message('runtimeKinds.scope.capability', {}),
    runtime: message('runtimeKinds.scope.runtime', {}),
    'group-config': message('runtimeKinds.scope.group-config', {}),
    host: message('runtimeKinds.scope.host', {}),
    agent: message('runtimeKinds.scope.agent', {}),
    container: message('runtimeKinds.scope.container', {}),
    delivery: message('runtimeKinds.scope.delivery', {}),
    observability: message('runtimeKinds.scope.observability', {}),
    routing: message('runtimeKinds.scope.routing', {}),
    schedule: message('runtimeKinds.scope.schedule', {}),
    security: message('runtimeKinds.scope.security', {}),
    task: message('runtimeKinds.scope.task', {}),
    aggregator: message('runtimeKinds.scope.aggregator', {}),
    attachment: message('runtimeKinds.scope.attachment', {}),
    chronicle: message('runtimeKinds.scope.chronicle', {}),
    inbound: message('runtimeKinds.scope.inbound', {}),
    'self-mod': message('runtimeKinds.scope.self-mod', {}),
    maintenance: message('runtimeKinds.scope.maintenance', {}),
    extension: message('runtimeKinds.scope.extension', {}),
    'word-daily': message('runtimeKinds.scope.word-daily', {}),
    backup: message('runtimeKinds.scope.backup', {}),
    'x-auth': message('runtimeKinds.scope.x-auth', {}),
    channel: message('runtimeKinds.scope.channel', {}),
  };
  const actionMap: Record<string, MessageRef> = {
    'cli-repaired': message('runtimeKinds.action.cli-repaired', {}),
    'sweep-slow': message('runtimeKinds.action.sweep-slow', {}),
    'build-started': message('runtimeKinds.action.build-started', {}),
    'cli-repair-failed': message('runtimeKinds.action.cli-repair-failed', {}),
    'source-degraded': message('runtimeKinds.action.source-degraded', {}),
    'source-recovered': message('runtimeKinds.action.source-recovered', {}),
    'digest-data-missing': message('runtimeKinds.action.digest-data-missing', {}),
    'digest-data-recovered': message('runtimeKinds.action.digest-data-recovered', {}),
    'wechat-mirror-failed': message('runtimeKinds.action.wechat-mirror-failed', {}),
    'wechat-mirror-queued': message('runtimeKinds.action.wechat-mirror-queued', {}),
    'budget-warning': message('runtimeKinds.action.budget-warning', {}),
    'budget-exhausted': message('runtimeKinds.action.budget-exhausted', {}),
    'attachment-missing': message('runtimeKinds.action.attachment-missing', {}),
    'preflight-rejected': message('runtimeKinds.action.preflight-rejected', {}),
    'review-fork-dispatched': message('runtimeKinds.action.review-fork-dispatched', {}),
    'turn-hook-failed': message('runtimeKinds.action.turn-hook-failed', {}),
    'outbound-write-degraded': message('runtimeKinds.action.outbound-write-degraded', {}),
    'inbound-read-verified': message('runtimeKinds.action.inbound-read-verified', {}),
    'tool-guard-start-failed': message('runtimeKinds.action.tool-guard-start-failed', {}),
    'tool-guard-started': message('runtimeKinds.action.tool-guard-started', {}),
    'mcp-tool-not-selected': message('runtimeKinds.action.mcp-tool-not-selected', {}),
    'tool-mention-gap': message('runtimeKinds.action.tool-mention-gap', {}),
    'tool-mentions-matched': message('runtimeKinds.action.tool-mentions-matched', {}),
    'chat-blocked-by-task': message('runtimeKinds.action.chat-blocked-by-task', {}),
    'chat-block-cleared': message('runtimeKinds.action.chat-block-cleared', {}),
    'snapshot-source-checked': message('runtimeKinds.action.snapshot-source-checked', {}),
    'finding-case-stalled': message('runtimeKinds.action.finding-case-stalled', {}),
    'failure-receipt-undeliverable': message('runtimeKinds.action.failure-receipt-undeliverable', {}),
    'task-parked': message('runtimeKinds.action.task-parked', {}),
    'accept-probe-succeeded': message('runtimeKinds.action.accept-probe-succeeded', {}),
    'upstream-degraded': message('runtimeKinds.action.upstream-degraded', {}),
    'upstream-recovered': message('runtimeKinds.action.upstream-recovered', {}),
    'start-failed': message('runtimeKinds.action.start-failed', {}),
    'db-vacuumed': message('runtimeKinds.action.db-vacuumed', {}),
    'db-vacuum-skipped': message('runtimeKinds.action.db-vacuum-skipped', {}),
    'replay-deferred': message('runtimeKinds.action.replay-deferred', {}),
    'score-write-failed': message('runtimeKinds.action.score-write-failed', {}),
    'digest-evidence-downgraded': message('runtimeKinds.action.digest-evidence-downgraded', {}),
    'fetch-stale': message('runtimeKinds.action.fetch-stale', {}),
    'fetch-completed': message('runtimeKinds.action.fetch-completed', {}),
    'fetch-recovered': message('runtimeKinds.action.fetch-recovered', {}),
    'gate-failed': message('runtimeKinds.action.gate-failed', {}),
    'mail-wake': message('runtimeKinds.action.mail-wake', {}),
    'mail-wake-failed': message('runtimeKinds.action.mail-wake-failed', {}),
    wake: message('runtimeKinds.action.wake', {}),
    'wake-failed': message('runtimeKinds.action.wake-failed', {}),
    judgement: message('runtimeKinds.action.judgement', {}),
    'review-handed': message('runtimeKinds.action.review-handed', {}),
    'memory-written': message('runtimeKinds.action.memory-written', {}),
    'memory-writeback-failed': message('runtimeKinds.action.memory-writeback-failed', {}),
    'session-expired': message('runtimeKinds.action.session-expired', {}),
    'session-restored': message('runtimeKinds.action.session-restored', {}),
    'channel-request': message('runtimeKinds.action.channel-request', {}),
    'event-loop-stall': message('runtimeKinds.action.event-loop-stall', {}),
    'unavailable-invoked': message('runtimeKinds.action.unavailable-invoked', {}),
    'route-invalid': message('runtimeKinds.action.route-invalid', {}),
    'retry-scheduled': message('runtimeKinds.action.retry-scheduled', {}),
    'permanent-cancelled': message('runtimeKinds.action.permanent-cancelled', {}),
    'sdk-error': message('runtimeKinds.action.sdk-error', {}),
    'mcp-tool-error': message('runtimeKinds.action.mcp-tool-error', {}),
    'mcp-tool-succeeded': message('runtimeKinds.action.mcp-tool-succeeded', {}),
    'review-fork-failed': message('runtimeKinds.action.review-fork-failed', {}),
    'review-fork-completed': message('runtimeKinds.action.review-fork-completed', {}),
    'chronicle-ingest-failed': message('runtimeKinds.action.chronicle-ingest-failed', {}),
    'adapter-failed': message('runtimeKinds.action.adapter-failed', {}),
    'apply-failed': message('runtimeKinds.action.apply-failed', {}),
    'dispatch-malformed': message('runtimeKinds.action.dispatch-malformed', {}),
    'access-denied': message('runtimeKinds.action.access-denied', {}),
    'actor-overridden': message('runtimeKinds.action.actor-overridden', {}),
    'heartbeat-stale': message('runtimeKinds.action.heartbeat-stale', {}),
    'spawn-failed': message('runtimeKinds.action.spawn-failed', {}),
    'image-missing': message('runtimeKinds.action.image-missing', {}),
    'creation-record-cleared': message('runtimeKinds.action.creation-record-cleared', {}),
    spawned: message('runtimeKinds.action.spawned', {}),
    exited: message('runtimeKinds.action.exited', {}),
    killed: message('runtimeKinds.action.killed', {}),
    delivered: message('runtimeKinds.action.delivered', {}),
    dropped: message('runtimeKinds.action.dropped', {}),
    'retry-exhausted': message('runtimeKinds.action.retry-exhausted', {}),
    'terminal-denied': message('runtimeKinds.action.terminal-denied', {}),
    'event-write-failed': message('runtimeKinds.action.event-write-failed', {}),
    'snapshot-parse-error': message('runtimeKinds.action.snapshot-parse-error', {}),
    'attachment-rejected': message('runtimeKinds.action.attachment-rejected', {}),
    'mount-denied': message('runtimeKinds.action.mount-denied', {}),
    'unauthorized-clicker': message('runtimeKinds.action.unauthorized-clicker', {}),
    failed: message('runtimeKinds.action.failed', {}),
    started: message('runtimeKinds.action.started', {}),
    completed: message('runtimeKinds.action.completed', {}),
    resumed: message('runtimeKinds.action.resumed', {}),
    paused: message('runtimeKinds.action.paused', {}),
    timeout: message('runtimeKinds.action.timeout', {}),
    created: message('runtimeKinds.action.created', {}),
    updated: message('runtimeKinds.action.updated', {}),
    'daily-summary': message('runtimeKinds.action.daily-summary', {}),
    'error-streak': message('runtimeKinds.action.error-streak', {}),
    'silent-streak': message('runtimeKinds.action.silent-streak', {}),
    gc: message('runtimeKinds.action.gc', {}),
    applied: message('runtimeKinds.action.applied', {}),
    read: message('runtimeKinds.action.read', {}),
    'test-captured': message('runtimeKinds.action.test-captured', {}),
    'journal-write-failed': message('runtimeKinds.action.journal-write-failed', {}),
    'replay-dead-letter': message('runtimeKinds.action.replay-dead-letter', {}),
    'route-failed': message('runtimeKinds.action.route-failed', {}),
    'route-recovered': message('runtimeKinds.action.route-recovered', {}),
    'accept-probe-failed': message('runtimeKinds.action.accept-probe-failed', {}),
    'recurrence-compute-failed': message('runtimeKinds.action.recurrence-compute-failed', {}),
    'task-failed-after-max-retries': message('runtimeKinds.action.task-failed-after-max-retries', {}),
    'task-reset-with-backoff': message('runtimeKinds.action.task-reset-with-backoff', {}),
    'install-failed': message('runtimeKinds.action.install-failed', {}),
    'rebuild-failed': message('runtimeKinds.action.rebuild-failed', {}),
    outcome: message('runtimeKinds.action.outcome', {}),
    'skill-gc': message('runtimeKinds.action.skill-gc', {}),
    'unknown-destination': message('runtimeKinds.action.unknown-destination', {}),
    'no-message-blocks': message('runtimeKinds.action.no-message-blocks', {}),
    'handler-failed': message('runtimeKinds.action.handler-failed', {}),
    'access-gate-failed': message('runtimeKinds.action.access-gate-failed', {}),
    'service-start-failed': message('runtimeKinds.action.service-start-failed', {}),
    'service-stop-timeout': message('runtimeKinds.action.service-stop-timeout', {}),
    queued: message('runtimeKinds.action.queued', {}),
    'target-unavailable': message('runtimeKinds.action.target-unavailable', {}),
    stale: message('runtimeKinds.action.stale', {}),
    recovered: message('runtimeKinds.action.recovered', {}),
    'apply-retry-scheduled': message('runtimeKinds.action.apply-retry-scheduled', {}),
    'service-skipped': message('runtimeKinds.action.service-skipped', {}),
    'service-stop-failed': message('runtimeKinds.action.service-stop-failed', {}),
    'outcome-unknown': message('runtimeKinds.action.outcome-unknown', {}),
    'tool-outcome-unknown': message('runtimeKinds.action.tool-outcome-unknown', {}),
    'duplicate-keys': message('runtimeKinds.action.duplicate-keys', {}),
  };
  return scope && action
    ? {
        scope: Object.hasOwn(scopeMap, scope) ? m(scopeMap[scope]) : scope,
        action: Object.hasOwn(actionMap, action) ? m(actionMap[action]) : action.replaceAll('-', ' '),
      }
    : null;
}

export function taskStatusToSeverity(status: string): SeverityLevel {
  switch (status) {
    case 'failed':
      return 'error';
    case 'paused':
      return 'warn';
    default:
      return 'info';
  }
}
