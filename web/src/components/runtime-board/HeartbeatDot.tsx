import { cn } from '../../lib/cn';

export type HeartbeatStateT = 'missing' | 'live' | 'idle' | 'stale';

const LIVE_THRESHOLD_MS = 60_000;
const STALE_THRESHOLD_MS = 5 * 60_000;

export function heartbeatState(ageMs: number | null): HeartbeatStateT {
  if (ageMs === null) return 'missing';
  if (ageMs < LIVE_THRESHOLD_MS) return 'live';
  if (ageMs < STALE_THRESHOLD_MS) return 'idle';
  return 'stale';
}

const COLOR_BY_STATE: Record<HeartbeatStateT, string> = {
  live: 'bg-info',
  idle: 'bg-warning',
  stale: 'bg-danger',
  missing: 'bg-idle',
};

function formatAge(ageMs: number | null): string {
  if (ageMs === null) return '从未记录';
  if (ageMs < 1000) return '刚刚';
  if (ageMs < 60_000) return `${Math.floor(ageMs / 1000)} 秒前`;
  if (ageMs < 3_600_000) return `${Math.floor(ageMs / 60_000)} 分钟前`;
  if (ageMs < 86_400_000) return `${Math.floor(ageMs / 3_600_000)} 小时前`;
  return `${Math.floor(ageMs / 86_400_000)} 天前`;
}

function stateText(state: HeartbeatStateT): string {
  if (state === 'live') return '正常';
  if (state === 'idle') return '变慢';
  if (state === 'stale') return '过期';
  return '缺失';
}

export function HeartbeatDot({ ageMs, className }: { ageMs: number | null; className?: string }) {
  const state = heartbeatState(ageMs);
  return (
    <span
      role="img"
      data-heartbeat-state={state}
      aria-label={`心跳${stateText(state)}（${formatAge(ageMs)}）`}
      className={cn('inline-block h-2 w-2 rounded-full', COLOR_BY_STATE[state], className)}
    />
  );
}
