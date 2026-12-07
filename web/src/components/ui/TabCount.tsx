import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

export function TabCount({ children, className }: { children?: ReactNode; className?: string }) {
  if (children === null || children === undefined || children === false || children === '') return null;
  return <span className={cn('text-meta tabular-nums text-text-muted', className)}>{children}</span>;
}

export const TAB_WITH_COUNT = 'inline-flex items-baseline';

export const TAB_SELECTED = 'font-semibold text-text shadow-[inset_0_-2px_0_var(--accent)]';

export function tabClass(active: boolean, disabled = false): string {
  return cn(
    'focus-ring inline-flex h-[36px] shrink-0 items-baseline gap-[6px] whitespace-nowrap pt-[9px] text-row outline-none',
    active ? TAB_SELECTED : 'text-text-muted',
    !active && !disabled && 'hover:text-text',
    disabled && 'cursor-not-allowed text-text-disabled',
  );
}
