import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

export function Segment<T extends string>({
  value,
  options,
  onChange,
  size = 'md',
  className,
}: {
  value: T;
  options: SegmentOption<T>[];
  onChange: (value: T) => void;
  size?: 'md' | 'sm' | 'compact';
  className?: string;
}) {
  return (
    <div
      className={cn(
        'inline-flex gap-[2px] rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] p-[3px]',
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            disabled={opt.disabled}
            onClick={() => onChange(opt.value)}
            className={cn(
              'focus-ring whitespace-nowrap rounded-xs outline-none transition-colors duration-100',
              size === 'sm'
                ? 'px-[10px] py-[3px] text-[12px] leading-[18px]'
                : size === 'compact'
                  ? 'px-[12px] py-[4px] text-[13px] leading-[18px] max-md:px-[8px]'
                  : 'px-[12px] py-[5px] text-row',
              opt.disabled
                ? 'cursor-not-allowed text-text-disabled'
                : active
                  ? 'bg-inset-selected font-semibold text-text shadow-[inset_0_0_0_1px_var(--border-strong)] dark:shadow-none'
                  : 'text-text-secondary hover:text-text',
              opt.disabled &&
                active &&
                'bg-inset-selected font-semibold shadow-[inset_0_0_0_1px_var(--border)] dark:shadow-none',
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
