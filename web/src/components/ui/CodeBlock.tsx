import { useState, type ReactNode } from 'react';
import { cn } from '../../lib/cn';

export function CodeBlock({
  children,
  label,
  copyLabel,
  copiedLabel,
  tone = 'default',
  className,
}: {
  children: string;
  label?: ReactNode;
  copyLabel?: string;
  copiedLabel?: string;
  tone?: 'default' | 'error';
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(children);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className={cn('flex min-w-0 flex-col gap-[6px]', className)}>
      {label || copyLabel ? (
        <div className="flex items-center">
          <span className="flex-1 text-meta text-text-muted">{label}</span>
          {copyLabel ? (
            <button
              type="button"
              onClick={copy}
              className="rounded-xs text-meta text-accent-text outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              {copied && copiedLabel ? copiedLabel : copyLabel}
            </button>
          ) : null}
        </div>
      ) : null}
      <pre
        data-code-tone={tone}
        className={cn(
          'max-h-[480px] overflow-auto whitespace-pre-wrap rounded-sm px-[12px] py-[10px] font-mono text-[13px] leading-[20px] [overflow-wrap:anywhere]',
          tone === 'error'
            ? 'bg-danger-soft text-danger-text'
            : 'bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] text-text-secondary',
        )}
      >
        {children}
      </pre>
    </div>
  );
}

export interface LegendItem {
  label: string;
  key?: string;
  detail?: string;
  color: string;
}

export function ChartFrame({
  title,
  summary,
  range,
  legend,
  legendLabel,
  children,
  footnote,
  className,
  ...data
}: {
  [data: `data-${string}`]: string | undefined;
  title: ReactNode;
  summary?: ReactNode;
  range?: ReactNode;
  legend?: LegendItem[];
  legendLabel?: string;
  children: ReactNode;
  footnote?: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={cn('flex min-w-0 flex-col gap-[16px] rounded-md border border-border bg-surface p-[20px]', className)}
      {...data}
    >
      <header className="flex items-center gap-[12px]">
        <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
          <h3 className="text-row font-semibold text-text">{title}</h3>
          {summary ? <p className="text-meta text-text-muted tabular-nums">{summary}</p> : null}
        </div>
        {range}
      </header>
      {legend && legend.length > 0 ? (
        <ul className="flex flex-wrap gap-x-[18px] gap-y-[6px]" aria-label={legendLabel} data-chart-legend>
          {legend.map((item) => (
            <li key={item.key ?? item.label} className="flex items-center gap-[6px] text-meta text-text-secondary">
              <span aria-hidden className="size-[8px] rounded-[2px]" style={{ backgroundColor: item.color }} />
              {item.label}
              {item.detail ? (
                <span className="tabular-nums text-text-muted" data-legend-total={item.key ?? item.label}>
                  {item.detail}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="min-w-0">{children}</div>
      {footnote ? <p className="text-meta text-text-muted">{footnote}</p> : null}
    </section>
  );
}
