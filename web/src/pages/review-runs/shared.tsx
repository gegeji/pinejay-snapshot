import { StatusDot, type StatusTone } from '../../components/ui/StatusDot';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import type { ReviewRunStatus } from './types';

export const REVIEW_RUNS_ROUTE = '/review-runs';
export const REVIEW_RUNS_API = '/api/runtime-board/hermes/review-runs';

export function reviewRunPath(runId: string): string {
  return `${REVIEW_RUNS_ROUTE}/${encodeURIComponent(runId)}`;
}

const pad = (n: number) => String(n).padStart(2, '0');

function local(iso: string): Date | null {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function shortDateTime(iso: string): string {
  const d = local(iso);
  return d ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` : iso;
}

export function fullDate(iso: string): string {
  const d = local(iso);
  return d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : iso;
}

export function clock(iso: string): string {
  const d = local(iso);
  return d ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : iso;
}

export function monthDay(date: string): string {
  return /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(5, 10) : date;
}

export function durationMessage(fromIso: string, toIso: string): MessageRef {
  const seconds = Math.max(0, Math.round((new Date(toIso).getTime() - new Date(fromIso).getTime()) / 1000));
  if (seconds < 1) return message('reviewRun.duration.underSecond', {});
  if (seconds < 60) return message('reviewRun.duration.seconds', { n: seconds });
  return message('reviewRun.duration.minutes', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
}

export const CHIP = 'inline-flex items-center gap-[6px] rounded-pill px-[8px] py-[2px] text-[12px] leading-[16px]';

const STATUS_TONE: Record<ReviewRunStatus, StatusTone> = {
  pushed: 'positive',
  silent: 'idle',
  incomplete: 'warning',
  prepare_failed: 'danger',
  running: 'info',
};

export function RunStatus({ status, m }: { status: ReviewRunStatus; m: (ref: MessageRef) => string }) {
  return (
    <StatusDot tone={STATUS_TONE[status]} data-status={status}>
      {m(message(`reviewRuns.status.${status}`, {}))}
    </StatusDot>
  );
}
