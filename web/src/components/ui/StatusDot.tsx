import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

export type StatusTone = 'positive' | 'warning' | 'danger' | 'info' | 'idle';

const DOT_CLASS: Record<StatusTone, string> = {
  positive: 'text-positive',
  warning: 'text-warning',
  danger: 'text-danger',
  info: 'text-info',
  idle: 'text-idle',
};

export function Dot({ hollow = false, className }: { hollow?: boolean; className?: string }) {
  return (
    <span
      aria-hidden
      data-dot={hollow ? 'hollow' : 'solid'}
      className={cn(
        'inline-block size-[7px] shrink-0 rounded-full',
        hollow ? 'border-[1.5px] border-current' : 'bg-current',
        className,
      )}
    />
  );
}

export function StatusDot({
  tone,
  children,
  className,
  ...data
}: {
  tone: StatusTone;
  children?: ReactNode;
  className?: string;
  id?: string;
  [data: `data-${string}`]: string | undefined;
}) {
  return (
    <span
      data-status-dot={tone}
      className={cn('inline-flex items-center gap-[5px] text-meta text-text-secondary', className)}
      {...data}
    >
      <Dot hollow={tone === 'idle'} className={cn('self-center', DOT_CLASS[tone])} />
      {children !== undefined && children !== null && children !== false && children !== '' ? (
        <span>{children}</span>
      ) : null}
    </span>
  );
}
