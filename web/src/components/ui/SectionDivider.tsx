import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

export function SectionDivider({
  tone = 'default',
  children,
  className,
}: {
  tone?: 'default' | 'alarm';
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex items-center gap-2.5 px-5 pb-1.5 pt-3 text-meta',
        tone === 'alarm' ? 'text-danger-text' : 'text-text-muted',
        className,
      )}
    >
      <span>{children}</span>
      <span aria-hidden className={cn('h-px flex-1', tone === 'alarm' ? 'bg-danger/30' : 'bg-border')} />
    </div>
  );
}
