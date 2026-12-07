import type { ReactNode } from 'react';
import { Ellipsis } from 'lucide-react';
import { cn } from '../../lib/cn';

export function ListGroup({
  children,
  className,
  ...props
}: { children: ReactNode; className?: string } & Omit<
  React.ComponentPropsWithoutRef<'div'>,
  'className' | 'children'
>) {
  return (
    <div
      className={cn('flex flex-col gap-[2px] rounded-md border border-border bg-surface p-[4px]', className)}
      {...props}
    >
      {children}
    </div>
  );
}

export function ListRow({
  title,
  meta,
  status,
  selected = false,
  disabled = false,
  onClick,
  className,
}: {
  title: ReactNode;
  meta?: ReactNode;
  status?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  className?: string;
}) {
  const interactive = onClick !== undefined;
  const body = (
    <>
      <span className="flex min-w-0 flex-1 flex-col gap-[2px] text-left">
        <span
          className={cn(
            'truncate text-row',
            selected ? 'font-semibold text-text' : 'font-medium text-text',
            disabled && 'text-text-disabled',
          )}
        >
          {title}
        </span>
        {meta ? (
          <span
            className={cn(
              'truncate text-meta',
              selected ? 'text-text-secondary' : 'text-text-muted',
              disabled && 'text-text-disabled',
            )}
          >
            {meta}
          </span>
        ) : null}
      </span>
      {status ? <span className="w-[92px] shrink-0">{status}</span> : null}
    </>
  );
  const classes = cn(
    'flex w-full items-center gap-[12px] rounded-sm px-[12px] py-[9px] outline-none',
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
    selected ? 'bg-item-current' : interactive && !disabled && 'hover:bg-hover',
    className,
  );
  return interactive ? (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-current={selected || undefined}
      className={classes}
    >
      {body}
    </button>
  ) : (
    <div aria-current={selected || undefined} className={classes}>
      {body}
    </div>
  );
}

export function Table({
  children,
  className,
  ...props
}: { children: ReactNode; className?: string } & Omit<
  React.ComponentPropsWithoutRef<'div'>,
  'className' | 'children'
>) {
  return (
    <div
      role="table"
      className={cn('flex flex-col rounded-md border border-border bg-surface p-[4px]', className)}
      {...props}
    >
      {children}
    </div>
  );
}

export function TableHead({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      role="row"
      className={cn('flex items-center gap-[16px] px-[12px] py-[8px] text-meta text-text-muted', className)}
    >
      {children}
    </div>
  );
}

export function TableRow({
  children,
  onClick,
  selected,
  className,
  ...data
}: {
  children: ReactNode;
  onClick?: () => void;
  selected?: boolean;
  className?: string;
  [data: `data-${string}`]: string | undefined;
}) {
  return (
    <div
      role="row"
      onClick={onClick}
      aria-selected={selected || undefined}
      className={cn(
        'flex items-center gap-[16px] rounded-sm px-[12px] py-[10px] text-row text-text',
        selected ? 'bg-item-current' : onClick && 'cursor-pointer hover:bg-hover',
        className,
      )}
      {...data}
    >
      {children}
    </div>
  );
}

export function TableCell({
  children,
  width,
  align = 'left',
  kind = 'text',
  head = false,
  className,
}: {
  children?: ReactNode;
  width?: number;
  align?: 'left' | 'right';
  kind?: 'text' | 'number' | 'id';
  head?: boolean;
  className?: string;
}) {
  return (
    <div
      role={head ? 'columnheader' : 'cell'}
      style={width ? { width } : undefined}
      className={cn(
        'min-w-0',
        width ? 'shrink-0' : 'flex-1',
        align === 'right' && 'text-right',
        kind === 'number' && 'tabular-nums',
        kind === 'id' && 'text-mono text-text-muted',
        className,
      )}
    >
      {children}
    </div>
  );
}

function pageWindow(page: number, pageCount: number): Array<number | 'gap'> {
  if (pageCount <= 7) return Array.from({ length: pageCount }, (_, i) => i + 1);
  const pages = new Set([1, pageCount, page - 1, page, page + 1]);
  const sorted = [...pages].filter((p) => p >= 1 && p <= pageCount).sort((a, b) => a - b);
  const out: Array<number | 'gap'> = [];
  sorted.forEach((p, i) => {
    if (i > 0 && p - sorted[i - 1]! > 1) out.push('gap');
    out.push(p);
  });
  return out;
}

export function Pagination({
  page,
  pageCount,
  onPageChange,
  summary,
  previousLabel,
  nextLabel,
  pageLabel,
  className,
}: {
  page: number;
  pageCount: number;
  onPageChange: (page: number) => void;
  summary?: ReactNode;
  previousLabel: string;
  nextLabel: string;
  pageLabel: (page: number) => string;
  className?: string;
}) {
  const button =
    'flex h-[28px] min-w-[28px] items-center justify-center rounded-xs px-[8px] text-row outline-none hover:bg-hover ' +
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:text-text-disabled disabled:hover:bg-transparent';
  return (
    <nav
      aria-label={summary ? undefined : 'pagination'}
      className={cn('flex flex-wrap items-center gap-[16px]', className)}
    >
      {summary ? <span className="text-meta text-text-muted tabular-nums">{summary}</span> : null}
      <div className="flex gap-[2px]">
        <button
          type="button"
          className={cn(button, 'text-text-secondary')}
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          {previousLabel}
        </button>
        {pageWindow(page, pageCount).map((entry, index) =>
          entry === 'gap' ? (
            <span
              key={`gap-${index}`}
              aria-hidden
              data-page-gap
              className="flex h-[28px] min-w-[28px] items-center justify-center text-row text-text-disabled"
            >
              <Ellipsis size={14} />
            </span>
          ) : (
            <button
              key={entry}
              type="button"
              aria-label={pageLabel(entry)}
              aria-current={entry === page ? 'page' : undefined}
              onClick={() => onPageChange(entry)}
              className={cn(
                button,
                entry === page ? 'bg-nav-current font-semibold text-accent-text' : 'text-text-secondary',
              )}
            >
              {entry}
            </button>
          ),
        )}
        <button
          type="button"
          className={cn(button, 'text-text-secondary')}
          disabled={page >= pageCount}
          onClick={() => onPageChange(page + 1)}
        >
          {nextLabel}
        </button>
      </div>
    </nav>
  );
}
