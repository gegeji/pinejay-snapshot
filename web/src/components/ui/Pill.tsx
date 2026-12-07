import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

export type PillSev = 'neutral' | 'accent' | 'success' | 'warn' | 'error';

const SEV_CLASS: Record<PillSev, string> = {
  neutral: 'bg-tag text-text-secondary',
  accent: 'bg-accent-soft text-accent-text',
  success: 'bg-positive-soft text-text',
  warn: 'bg-warning-soft text-text',
  error: 'bg-danger-soft text-text',
};

export function Pill({
  children,
  sev = 'neutral',
  className,
}: {
  children: ReactNode;
  sev?: PillSev;
  className?: string;
}) {
  if (children === null || children === undefined || children === false || children === '') return null;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap rounded-xs px-2 py-[2px] text-meta',
        SEV_CLASS[sev],
        className,
      )}
    >
      {children}
    </span>
  );
}
