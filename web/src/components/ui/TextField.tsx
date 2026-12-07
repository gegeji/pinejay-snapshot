import { forwardRef, type ComponentPropsWithoutRef } from 'react';
import { Search } from 'lucide-react';
import { cn } from '../../lib/cn';

const EDGE =
  'shadow-[inset_0_0_0_1px_var(--border-strong)] hover:shadow-[inset_0_0_0_1px_var(--text-disabled)] ' +
  'focus-within:shadow-[inset_0_0_0_2px_var(--accent)] aria-[invalid=true]:shadow-[inset_0_0_0_2px_var(--danger)] ' +
  'has-[[aria-invalid=true]]:shadow-[inset_0_0_0_2px_var(--danger)] ' +
  'has-[:disabled]:bg-inset has-[:disabled]:shadow-[inset_0_0_0_1px_var(--border)]';

const FIELD =
  'min-w-0 flex-1 bg-transparent text-row text-text outline-none placeholder:text-text-placeholder ' +
  'disabled:cursor-not-allowed disabled:text-text-disabled disabled:placeholder:text-text-disabled';

type InputProps = Omit<ComponentPropsWithoutRef<'input'>, 'size'> & { invalid?: boolean; wrapperClassName?: string };

export const TextField = forwardRef<HTMLInputElement, InputProps>(function TextField(
  { invalid, className, wrapperClassName, ...props },
  ref,
) {
  return (
    <span className={cn('flex h-[32px] items-center rounded-sm bg-surface px-[10px]', EDGE, wrapperClassName)}>
      <input ref={ref} aria-invalid={invalid || undefined} className={cn(FIELD, className)} {...props} />
    </span>
  );
});

export const SearchField = forwardRef<HTMLInputElement, InputProps>(function SearchField(
  { invalid, className, wrapperClassName, ...props },
  ref,
) {
  return (
    <span
      className={cn('flex h-[32px] items-center gap-[6px] rounded-sm bg-surface px-[10px]', EDGE, wrapperClassName)}
    >
      <Search size={14} aria-hidden className="shrink-0 text-text-muted" />
      <input
        ref={ref}
        type="search"
        aria-invalid={invalid || undefined}
        className={cn(FIELD, '[&::-webkit-search-cancel-button]:hidden', className)}
        {...props}
      />
    </span>
  );
});

export const TextArea = forwardRef<
  HTMLTextAreaElement,
  ComponentPropsWithoutRef<'textarea'> & { invalid?: boolean; wrapperClassName?: string }
>(function TextArea({ invalid, className, wrapperClassName, rows = 3, ...props }, ref) {
  return (
    <span className={cn('flex rounded-sm bg-surface px-[10px] py-[8px]', EDGE, wrapperClassName)}>
      <textarea
        ref={ref}
        rows={rows}
        aria-invalid={invalid || undefined}
        className={cn(FIELD, 'min-h-[60px] resize-y leading-[20px]', className)}
        {...props}
      />
    </span>
  );
});
