import { useEffect, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react';

import { cn } from '../../lib/cn';
import { DataFreshness, type DataFreshnessInfo } from './DataFreshness';
import { Notice, type NoticeTone } from './Notice';

export function PageScaffold({
  children,
  className,
  ...props
}: { children: ReactNode; className?: string } & ComponentPropsWithoutRef<'section'>) {
  return (
    <section className={cn('flex min-h-0 flex-1 flex-col bg-canvas', className)} {...props}>
      {children}
    </section>
  );
}

export function PageHeader({
  eyebrow,
  title,
  count,
  titleAside,
  note,
  actions,
  children,
  className,
  stackActions = false,
  freshness,
}: {
  className?: string;
  stackActions?: boolean;
  eyebrow?: ReactNode;
  title: string;
  count?: ReactNode;
  titleAside?: ReactNode;
  note?: ReactNode;
  freshness?: DataFreshnessInfo;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header
      className={cn(
        'flex flex-col gap-[12px] bg-canvas px-[16px] pb-[20px] pt-[20px] md:px-[32px] md:pt-[26px]',
        className,
      )}
    >
      <div className={cn('flex items-start gap-[16px]', stackActions && 'max-md:flex-col')}>
        <div className="flex min-w-0 grow flex-col gap-[2px]">
          {eyebrow ? <div className="text-[12px] leading-[16px] text-text-muted">{eyebrow}</div> : null}
          {count !== undefined && count !== null ? (
            <div className="flex items-baseline gap-[8px]">
              <h1 className="text-h1 text-text [overflow-wrap:anywhere]">{title}</h1>
              <span data-page-count className="text-[13px] leading-[18px] tabular-nums text-text-muted">
                {count}
              </span>
            </div>
          ) : titleAside ? (
            <div className="flex flex-wrap items-center gap-x-[12px] gap-y-[2px]">
              <h1 className="text-h1 text-text [overflow-wrap:anywhere]">{title}</h1>
              {titleAside}
            </div>
          ) : (
            <h1 className="text-h1 text-text [overflow-wrap:anywhere]">{title}</h1>
          )}
          {note ? <p className="text-[13px] leading-[18px] text-text-muted">{note}</p> : null}
          {freshness ? <DataFreshness {...freshness} /> : null}
        </div>
        {actions ? (
          <div
            className={cn(
              'ml-auto flex shrink-0 items-center gap-[8px]',
              stackActions && 'max-md:ml-0 max-md:w-full max-md:shrink',
            )}
          >
            {actions}
          </div>
        ) : null}
      </div>
      {children ? <div>{children}</div> : null}
    </header>
  );
}

export function MetricGrid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-2 gap-3 md:gap-4 xl:grid-cols-4">{children}</div>;
}

type MetricTone = 'neutral' | 'info' | 'warn' | 'error' | 'critical';

export function MetricCard({
  label,
  value,
  detail,
  tone = 'neutral',
  valueSize = 'lg',
}: {
  label: ReactNode;
  value: ReactNode;
  detail?: ReactNode;
  tone?: MetricTone;
  valueSize?: 'lg' | 'md';
}) {
  const valueColor: Record<MetricTone, string> = {
    neutral: 'text-text',
    info: 'text-text',
    warn: 'text-text',
    error: 'text-danger-text',
    critical: 'text-danger-text',
  };
  const valueType = valueSize === 'lg' ? 'text-[22px] font-semibold leading-[28px] tabular-nums' : 'text-h2';

  return (
    <div className="flex min-w-0 flex-col gap-[6px] rounded-md border border-border bg-surface px-[16px] py-[14px]">
      <div className="text-meta text-text-secondary">{label}</div>
      <div className={cn(valueType, valueColor[tone])}>{value}</div>
      {detail ? <div className="text-meta text-text-muted">{detail}</div> : null}
    </div>
  );
}

export function PageBody({
  children,
  className,
  ...props
}: { children: ReactNode; className?: string } & ComponentPropsWithoutRef<'div'>) {
  return (
    <div
      data-scroll-restore="page-body"
      className={cn('min-h-0 flex-1 overflow-auto px-[16px] pb-[24px] md:px-[32px] md:pb-[32px]', className)}
      {...props}
    >
      {children}
    </div>
  );
}

export function InlineNotice({
  children,
  tone = 'neutral',
  title,
  action,
}: {
  children: ReactNode;
  tone?: NoticeTone;
  title?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <Notice tone={tone} title={title} action={action}>
      {children}
    </Notice>
  );
}

const NARROW_QUERY = '(max-width: 767px)';

export function useMatchMedia(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}

export function useIsNarrow(): boolean {
  return useMatchMedia(NARROW_QUERY);
}
