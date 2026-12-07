import type { ComponentPropsWithoutRef, ReactNode } from 'react';

import { cn } from '../../lib/cn';

export function Panel({ children, className, ...props }: { children: ReactNode } & ComponentPropsWithoutRef<'div'>) {
  return (
    <div className={cn('overflow-hidden rounded-md border border-border bg-surface', className)} {...props}>
      {children}
    </div>
  );
}

export const PANEL_ROW = 'border-b border-border last:border-b-0';

export function PanelHeader({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('border-b border-border bg-inset px-[16px] py-[8px] text-meta text-text-muted', className)}>
      {children}
    </div>
  );
}

export function PanelSection({
  title,
  count,
  action,
  children,
  className,
  ...props
}: {
  title: ReactNode;
  count?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
} & Omit<ComponentPropsWithoutRef<'section'>, 'title'>) {
  return (
    <section className={cn('flex min-w-0 flex-col gap-[8px]', className)} {...props}>
      <div className="flex items-center justify-between gap-[8px]">
        <div className="flex items-baseline gap-[8px]">
          <h2 className="text-[15px] font-semibold leading-[20px] text-text">{title}</h2>
          {count != null ? <span className="text-meta tabular-nums text-text-muted">{count}</span> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}
