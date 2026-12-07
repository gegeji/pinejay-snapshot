import { ChevronsUpDown } from 'lucide-react';
import { cn } from '../../lib/cn';

export interface FilterSelectOption<T extends string> {
  value: T;
  label: string;
}

export function FilterSelect<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  className,
}: {
  label: string;
  value: T;
  options: Array<FilterSelectOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
}) {
  const current = options.find((option) => option.value === value);
  return (
    <label
      className={cn(
        'relative inline-flex h-[32px] items-center gap-[6px] whitespace-nowrap rounded-sm bg-surface px-[10px] text-row shadow-[inset_0_0_0_1px_var(--border-strong)] hover:shadow-[inset_0_0_0_1px_var(--text-disabled)] focus-within:shadow-[inset_0_0_0_2px_var(--accent)] has-[:disabled]:bg-inset has-[:disabled]:shadow-[inset_0_0_0_1px_var(--border)]',
        className,
      )}
    >
      <span className="text-meta text-text-muted">{label}</span>
      <span className="text-text">{current?.label}</span>
      <ChevronsUpDown size={12} aria-hidden className="shrink-0 text-text-muted" />
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as T)}
        className="absolute inset-0 cursor-pointer appearance-none opacity-0"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}
