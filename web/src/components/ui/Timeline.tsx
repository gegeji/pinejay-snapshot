import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { StatusDot, type StatusTone } from './StatusDot';

export interface TimelineEntry {
  id: string;
  tone: StatusTone;
  event: ReactNode;
  detail?: ReactNode;
  time: ReactNode;
}

export function Timeline({
  entries,
  label,
  className,
}: {
  entries: readonly TimelineEntry[];
  label?: string;
  className?: string;
}) {
  if (entries.length === 0) return null;
  return (
    <ol
      data-timeline
      aria-label={label}
      className={cn('flex flex-col rounded-md border border-border bg-surface p-[4px]', className)}
    >
      {entries.map((entry) => (
        <li key={entry.id} data-timeline-entry className="flex items-start gap-[10px] px-[12px] py-[9px]">
          <span className="mt-[4px] flex h-[8px] shrink-0 items-center" data-timeline-dot={entry.tone}>
            <StatusDot tone={entry.tone} className="gap-0" />
          </span>
          <div className="flex min-w-0 grow flex-col gap-[2px]">
            <div className="min-w-0 text-[12px] leading-[16px] text-text">{entry.event}</div>
            {entry.detail ? (
              <div className="min-w-0 text-[12px] leading-[16px] text-text-secondary">{entry.detail}</div>
            ) : null}
          </div>
          <div className="shrink-0 text-[12px] leading-[16px] text-text-secondary">{entry.time}</div>
        </li>
      ))}
    </ol>
  );
}

function StateCapsule({ children, current }: { children: ReactNode; current?: boolean }) {
  return (
    <span
      data-state-capsule={current ? 'current' : 'previous'}
      className={cn(
        'inline-flex items-center whitespace-nowrap rounded-full px-[8px] py-[1px] text-[12px] leading-[16px]',
        current ? 'bg-accent-soft text-accent-text' : 'bg-tag text-text-secondary',
      )}
    >
      {children}
    </span>
  );
}

export function StateChange({
  from,
  to,
  lead,
  currentIsNew = false,
}: {
  from?: ReactNode;
  to: ReactNode;
  lead?: ReactNode;
  currentIsNew?: boolean;
}) {
  return (
    <span className="inline-flex flex-wrap items-center gap-[6px]">
      {lead ? <span>{lead}</span> : null}
      {from ? (
        <>
          <StateCapsule>{from}</StateCapsule>
          <svg
            data-state-arrow
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
            className="shrink-0 text-text-muted"
          >
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </>
      ) : null}
      <StateCapsule current={currentIsNew}>{to}</StateCapsule>
    </span>
  );
}
