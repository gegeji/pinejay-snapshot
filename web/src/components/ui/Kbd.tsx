import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        'inline-flex min-h-4 min-w-4 items-center justify-center rounded-xs border border-border',
        'bg-surface px-1 text-mono text-text-muted',
        className,
      )}
    >
      {children}
    </kbd>
  );
}
