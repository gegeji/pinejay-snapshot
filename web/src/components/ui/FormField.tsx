import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

export function FormField({
  label,
  htmlFor,
  hint,
  error,
  alignControl = 'input',
  children,
  className,
  labelClassName,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: ReactNode;
  alignControl?: 'input' | 'inline';
  children: ReactNode;
  className?: string;
  labelClassName?: string;
}) {
  return (
    <div className={cn('flex flex-col gap-[6px] sm:flex-row sm:items-start sm:gap-[16px]', className)}>
      <label
        htmlFor={htmlFor}
        className={cn(
          'w-full shrink-0 text-row text-text-secondary sm:w-[112px]',
          alignControl === 'input' ? 'sm:pt-[7px]' : 'sm:pt-[1px]',
          labelClassName,
        )}
      >
        {label}
      </label>
      <div className="flex min-w-0 flex-1 flex-col gap-[6px]">
        {children}
        {error ? (
          <p role="alert" data-field-error="" className="flex items-center gap-[4px] text-meta text-danger-text">
            <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden className="shrink-0">
              <circle cx="12" cy="12" r="10" fill="none" stroke="var(--danger)" strokeWidth="2.5" />
              <path d="M12 8v4M12 16h.01" fill="none" stroke="var(--danger)" strokeWidth="2.5" strokeLinecap="round" />
            </svg>
            {error}
          </p>
        ) : hint ? (
          <p className="text-meta text-text-muted">{hint}</p>
        ) : null}
      </div>
    </div>
  );
}
