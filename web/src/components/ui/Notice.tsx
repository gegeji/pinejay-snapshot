import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { StatusGlyph } from './StatusGlyph';

export type NoticeTone = 'neutral' | 'info' | 'warn' | 'error' | 'success';

const TONE: Record<NoticeTone, { ground: string; level: 'info' | 'warn' | 'error' | 'success' | null }> = {
  neutral: { ground: 'bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)]', level: null },
  info: { ground: 'bg-info-soft', level: 'info' },
  warn: { ground: 'bg-warning-soft', level: 'warn' },
  error: { ground: 'bg-danger-soft', level: 'error' },
  success: { ground: 'bg-positive-soft', level: 'success' },
};

export function Notice({
  tone = 'info',
  title,
  action,
  children,
  className,
  role,
  compact = false,
  ...data
}: {
  tone?: NoticeTone;
  title?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  className?: string;
  role?: 'alert' | 'status';
  compact?: boolean;
  [data: `data-${string}`]: string | undefined;
}) {
  const t = TONE[tone];
  const banner = title !== undefined || action !== undefined;
  return (
    <div
      role={role ?? (tone === 'error' ? 'alert' : 'status')}
      data-notice={tone}
      className={cn(
        'flex gap-[10px] rounded-md',
        compact
          ? 'items-center py-[8px] pl-[12px] pr-[8px]'
          : cn('items-start', banner ? 'px-[14px] py-[12px]' : 'px-[12px] py-[10px]'),
        t.ground,
        className,
      )}
      {...data}
    >
      {t.level ? (
        <span className={cn('flex shrink-0', !compact && (banner ? 'pt-[2px]' : 'pt-[1px]'))}>
          <StatusGlyph level={t.level} size={compact ? 15 : 16} />
        </span>
      ) : null}
      <div className={cn('flex min-w-0 flex-1 flex-col', banner && 'gap-[2px]')}>
        {title ? <div className="text-row font-semibold leading-[20px] text-text">{title}</div> : null}
        {children ? (
          <div
            className={cn(
              'text-row text-text [overflow-wrap:anywhere]',
              title && 'text-text-secondary',
              compact && 'text-[13px] leading-[18px]',
            )}
          >
            {children}
          </div>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

const STATE_FRAME = 'flex flex-col items-center justify-center gap-[10px] px-[24px] py-[40px] text-center';

export function EmptyState({
  title,
  description,
  action,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn(STATE_FRAME, className)}>
      <div className="text-[14px] font-semibold leading-[20px] text-text">{title}</div>
      {description ? <div className="text-row text-text-muted">{description}</div> : null}
      {action}
    </div>
  );
}

export function ErrorState({
  title,
  description,
  action,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div role="alert" className={cn(STATE_FRAME, className)}>
      <StatusGlyph level="error" size={20} />
      <div className="text-[14px] font-semibold leading-[20px] text-text">{title}</div>
      {description ? <div className="text-row text-text-muted">{description}</div> : null}
      {action}
    </div>
  );
}

export function Skeleton({
  groups = [
    [200, 120],
    [240, 96],
    [180, 140],
  ],
  label,
  className,
}: {
  groups?: number[][];
  label: string;
  className?: string;
}) {
  return (
    <div role="status" aria-label={label} aria-busy="true" className={cn('flex flex-col gap-[14px]', className)}>
      {groups.map((lines, i) => (
        <div key={i} className="flex flex-col gap-[8px]">
          {lines.map((width, j) => (
            <div
              key={j}
              data-skeleton-line
              style={{ width }}
              className="h-[10px] max-w-full rounded-pill bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)]"
            />
          ))}
        </div>
      ))}
    </div>
  );
}
