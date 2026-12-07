import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

type PillTone = 'alert' | 'warn' | 'idle' | 'current';

const TONE_CLASS: Record<PillTone, string> = {
  alert: 'bg-danger-soft text-danger-text',
  warn: 'bg-warning-soft text-text',
  idle: 'bg-tag text-text-secondary',
  current: 'bg-accent-soft text-accent-text',
};

export function StatusPill({
  tone = 'idle',
  count,
  children,
  className,
}: {
  tone?: PillTone;
  count?: number;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      data-status-tone={tone}
      className={cn(
        'inline-flex min-h-[22px] items-center whitespace-nowrap gap-1.5 rounded-full px-2.5 py-0.5 text-meta font-semibold',
        TONE_CLASS[tone],
        className,
      )}
    >
      {count !== undefined ? <span className="tabular-nums">{count}</span> : null}
      {children}
    </span>
  );
}
