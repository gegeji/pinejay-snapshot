import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';

export const TRACE_TIME = 'w-[64px] shrink-0 text-meta tabular-nums text-text-muted';
export const TRACE_ICON = 'flex w-[16px] shrink-0 items-center justify-center';
export const TRACE_ACTION = 'hidden w-[64px] shrink-0 truncate md:block';
export const TRACE_BODY_INSET = 'md:pl-[76px] md:pr-[28px]';

export const DRAWER_ROW =
  'flex min-w-0 cursor-pointer list-none flex-wrap items-center gap-x-[12px] gap-y-[2px] rounded-sm px-[12px] py-[9px] text-row hover:bg-hover group-open:hover:bg-transparent md:flex-nowrap [&::-webkit-details-marker]:hidden';
export const DRAWER_BODY_INSET = 'md:pl-[188px] md:pr-[40px]';

export function DrawerRowCells({
  time,
  label,
  content,
  result = null,
  danger = false,
  duration = null,
}: {
  time: ReactNode;
  label: ReactNode;
  content: ReactNode;
  result?: ReactNode;
  danger?: boolean;
  duration?: ReactNode;
}) {
  const narrowOnlyWhenFailed = danger ? '' : 'max-md:hidden';
  return (
    <>
      <time className="w-[64px] shrink-0 font-mono text-[12px] leading-[18px] tabular-nums text-text-muted">
        {time}
      </time>
      <span className="shrink-0 text-text-secondary md:w-[88px]" data-row-label>
        {label}
      </span>
      <span className="order-last min-w-0 basis-full text-text [overflow-wrap:anywhere] md:order-none md:basis-0 md:flex-1">
        {content}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-[12px] md:contents">
        <span
          className={`whitespace-nowrap text-meta md:w-[88px] md:text-right ${narrowOnlyWhenFailed} ${
            danger ? 'text-danger-text' : 'text-text-muted'
          }`}
        >
          {result}
        </span>
        <span
          className={`whitespace-nowrap text-meta tabular-nums text-text-muted md:w-[48px] md:text-right ${narrowOnlyWhenFailed}`}
        >
          {duration}
        </span>
        <DetailsChevron />
      </span>
    </>
  );
}

export function StateChevron({ open }: { open: boolean }) {
  return open ? (
    <ChevronDown size={12} aria-hidden className="shrink-0 text-text-muted" />
  ) : (
    <ChevronRight size={12} aria-hidden className="shrink-0 text-text-muted" />
  );
}

export function DetailsChevron() {
  return (
    <>
      <ChevronRight size={12} aria-hidden className="shrink-0 text-text-muted group-open:hidden" />
      <ChevronDown size={12} aria-hidden className="hidden shrink-0 text-text-muted group-open:block" />
    </>
  );
}

export function Disclosure({
  summary,
  children,
  className,
  summaryClassName = '',
}: {
  summary: ReactNode;
  children: ReactNode;
  className?: string;
  summaryClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className={className} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary
        className={`flex min-w-0 cursor-pointer list-none items-center gap-[6px] [&::-webkit-details-marker]:hidden ${summaryClassName}`}
      >
        {summary}
        <StateChevron open={open} />
      </summary>
      {children}
    </details>
  );
}
