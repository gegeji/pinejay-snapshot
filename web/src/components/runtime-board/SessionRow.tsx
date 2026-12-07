import { CurrentToolPill } from './CurrentToolPill';
import { heartbeatState } from './HeartbeatDot';
import { toolElapsedMs } from './toolElapsed';
import { StatusPill } from '../ui/StatusPill';
import { cn } from '../../lib/cn';
import { healthStatusText, parseRuntimeTimestamp } from '../../lib/format';
import { useMessage } from '../../i18n';
import type { SessionHealthStatus, SessionView } from '../../types-snapshot-v2';
import { StatusDot, type StatusTone } from '../ui/StatusDot';

function dataStatusFor(health: SessionHealthStatus): 'running' | 'idle' | 'stale' | 'errored' | 'stopped' {
  switch (health) {
    case 'running':
      return 'running';
    case 'idle':
      return 'idle';
    case 'stuck':
      return 'stale';
    case 'error':
      return 'errored';
    case 'dormant':
      return 'stopped';
  }
}

function fallbackHealth(ageMs: number | null): SessionHealthStatus {
  return heartbeatState(ageMs) === 'live' ? 'running' : 'idle';
}

const HEALTH_TONE: Record<SessionHealthStatus, StatusTone> = {
  running: 'positive',
  idle: 'idle',
  stuck: 'warning',
  error: 'danger',
  dormant: 'idle',
};

function channelName(channelType: string, m: ReturnType<typeof useMessage>): string {
  switch (channelType) {
    case 'telegram':
      return m({ key: 'groups.detail.channelTelegram', params: {} });
    case 'wechat':
      return m({ key: 'groups.detail.channelWechat', params: {} });
    case 'web':
      return m({ key: 'groups.detail.channelWeb', params: {} });
    default:
      return channelType;
  }
}

function shortId(s: string): string {
  return s.length > 16 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s;
}

function heartbeatAgeMs(session: SessionView, now: Date): number | null {
  if (!session.heartbeat.exists || !session.heartbeat.mtime) return null;
  const t = parseRuntimeTimestamp(session.heartbeat.mtime)?.getTime() ?? Number.NaN;
  return Number.isNaN(t) ? null : Math.max(0, now.getTime() - t);
}

function relTime(iso: string | null, now: Date, m: ReturnType<typeof useMessage>): string {
  if (!iso) return m({ key: 'groups.detail.sessionNoRecord', params: {} });
  const t = parseRuntimeTimestamp(iso)?.getTime() ?? Number.NaN;
  if (Number.isNaN(t)) return m({ key: 'groups.detail.sessionNoRecord', params: {} });
  const ms = Math.max(0, now.getTime() - t);
  if (ms < 1000) return m({ key: 'time.justNow', params: {} });
  if (ms < 60_000) return m({ key: 'tasks.time.secondsAgo', params: { n: Math.floor(ms / 1000) } });
  if (ms < 3_600_000) return m({ key: 'tasks.time.minutesAgo', params: { n: Math.floor(ms / 60_000) } });
  if (ms < 86_400_000) return m({ key: 'tasks.time.hoursAgo', params: { n: Math.floor(ms / 3_600_000) } });
  return m({ key: 'tasks.time.daysAgo', params: { n: Math.floor(ms / 86_400_000) } });
}

export function SessionRow({
  session,
  selected,
  onSelect,
  now,
  columns = '',
}: {
  session: SessionView;
  selected: boolean;
  onSelect: (sessionId: string) => void;
  now: Date;
  columns?: string;
}) {
  const m = useMessage();
  const ageMs = heartbeatAgeMs(session, now);
  const health = session.healthStatus ?? fallbackHealth(ageMs);
  const hbState = heartbeatState(ageMs);
  const alarm = health === 'stuck' || health === 'error';
  const displayName = session.sessionName || session.displayName || shortId(session.id);
  const h = session.health;
  const showTopic = !!session.topicName && session.topicName.trim() !== displayName.trim();

  const lastTouched = session.lastActive ?? session.heartbeat.mtime ?? null;

  return (
    <button
      type="button"
      onClick={() => onSelect(session.id)}
      aria-selected={selected}
      data-session-id={session.id}
      data-agent-group-id={session.agentGroupId}
      data-status={dataStatusFor(health)}
      data-health-status={session.healthStatus ?? hbState}
      {...(alarm ? { 'data-alarm': 'true' } : {})}
      className={cn(
        'grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-[12px] gap-y-[2px] rounded-sm px-[12px] py-[9px] text-left transition-colors',
        columns,
        selected ? 'bg-item-current' : 'hover:bg-hover',
        'focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent',
      )}
    >
      <span className="flex min-w-0 flex-col gap-[2px] max-md:row-span-2" title={session.id}>
        <span className="min-w-0 truncate text-row font-medium text-text">{displayName}</span>
        {session.channelType ? (
          <span className={cn('truncate text-meta', selected ? 'text-text-secondary' : 'text-text-muted')}>
            {showTopic
              ? m({
                  key: 'groups.detail.sessionTopic',
                  params: { channel: channelName(session.channelType, m), topic: session.topicName! },
                })
              : m({ key: 'groups.detail.sessionChannel', params: { channel: channelName(session.channelType, m) } })}
          </span>
        ) : null}
      </span>

      <span className="flex min-w-0 flex-wrap items-center gap-[6px]">
        <StatusDot data-health-state={health} tone={HEALTH_TONE[health]} className="text-[13px] leading-[18px]">
          {healthStatusText(health, m)}
        </StatusDot>
        {session.currentTool ? (
          <CurrentToolPill
            tool={session.currentTool.tool}
            elapsedMs={toolElapsedMs(session.currentTool, now)}
            declaredTimeoutMs={session.currentTool.declaredTimeoutMs}
          />
        ) : null}
        {h && h.failed > 0 ? (
          <StatusPill tone="alert" count={h.failed}>
            {m({ key: 'groups.detail.sessionDeliveryFailed', params: {} })}
          </StatusPill>
        ) : null}
        {h && h.pendingDue > 0 ? (
          <StatusPill tone="warn" count={h.pendingDue}>
            {m({ key: 'groups.detail.sessionBacklog', params: {} })}
          </StatusPill>
        ) : null}
        {h && h.retrying > 0 ? (
          <StatusPill tone="warn" count={h.retrying}>
            {m({ key: 'groups.detail.sessionRetrying', params: {} })}
          </StatusPill>
        ) : null}
        {health === 'error' && session.lastError ? (
          <span className="min-w-0 basis-full truncate text-caption text-danger-text">{session.lastError}</span>
        ) : null}
      </span>

      <span
        className={cn(
          'text-meta max-md:col-start-2 max-md:text-right md:text-row md:text-right',
          selected ? 'text-text-secondary' : 'text-text-muted',
        )}
      >
        {relTime(lastTouched, now, m)}
      </span>
    </button>
  );
}
