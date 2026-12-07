import type { ReactNode } from 'react';
import { Checkbox as BaseCheckbox } from '@base-ui/react/checkbox';
import { Radio as BaseRadio } from '@base-ui/react/radio';
import { RadioGroup as BaseRadioGroup } from '@base-ui/react/radio-group';
import { Switch as BaseSwitch } from '@base-ui/react/switch';
import { Check } from 'lucide-react';
import { cn } from '../../lib/cn';

const FOCUS = 'outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';
const LABEL = 'inline-flex items-center gap-[8px] text-row text-text has-[[data-disabled]]:text-text-disabled';

export function Checkbox({
  checked,
  defaultChecked,
  onCheckedChange,
  disabled,
  children,
  className,
}: {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn(LABEL, !disabled && 'cursor-pointer', className)}>
      <BaseCheckbox.Root
        checked={checked}
        defaultChecked={defaultChecked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        className={cn(
          'flex size-[16px] shrink-0 items-center justify-center rounded-[4px] bg-surface shadow-[inset_0_0_0_1px_var(--text-disabled)]',
          'data-[checked]:bg-accent-text data-[checked]:shadow-none',
          'data-[disabled]:bg-inset data-[disabled]:shadow-[inset_0_0_0_1px_var(--border)]',
          'data-[disabled]:data-[checked]:bg-border-strong data-[disabled]:data-[checked]:shadow-none',
          FOCUS,
        )}
      >
        <BaseCheckbox.Indicator className="flex text-on-accent">
          <Check size={12} strokeWidth={3} aria-hidden />
        </BaseCheckbox.Indicator>
      </BaseCheckbox.Root>
      {children}
    </label>
  );
}

export function RadioGroup<T extends string>({
  value,
  onValueChange,
  disabled,
  children,
  className,
  ...aria
}: {
  value: T;
  onValueChange: (value: T) => void;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
  'aria-label'?: string;
}) {
  return (
    <BaseRadioGroup
      value={value}
      onValueChange={(next) => onValueChange(next as T)}
      disabled={disabled}
      className={cn('flex flex-col gap-[8px]', className)}
      {...aria}
    >
      {children}
    </BaseRadioGroup>
  );
}

export function Radio({
  value,
  disabled,
  children,
  className,
}: {
  value: string;
  disabled?: boolean;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn(LABEL, !disabled && 'cursor-pointer', className)}>
      <BaseRadio.Root
        value={value}
        disabled={disabled}
        className={cn(
          'size-[16px] shrink-0 rounded-full bg-surface shadow-[inset_0_0_0_1px_var(--text-disabled)]',
          'data-[checked]:shadow-[inset_0_0_0_5px_var(--accent-text)]',
          'data-[disabled]:bg-inset data-[disabled]:shadow-[inset_0_0_0_1px_var(--border)]',
          'data-[disabled]:data-[checked]:bg-surface data-[disabled]:data-[checked]:shadow-[inset_0_0_0_5px_var(--border-strong)]',
          FOCUS,
        )}
      />
      {children}
    </label>
  );
}

export function Switch({
  checked,
  defaultChecked,
  onCheckedChange,
  disabled,
  children,
  className,
  ...aria
}: {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  children?: ReactNode;
  className?: string;
  'aria-label'?: string;
}) {
  return (
    <label className={cn(LABEL, !disabled && 'cursor-pointer', className)}>
      <BaseSwitch.Root
        checked={checked}
        defaultChecked={defaultChecked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        className={cn(
          'flex h-[18px] w-[32px] shrink-0 items-center rounded-full bg-border-strong p-[2px] transition-colors',
          'data-[checked]:bg-accent-text',
          'data-[disabled]:bg-border data-[disabled]:data-[checked]:bg-border-strong',
          FOCUS,
        )}
        {...aria}
      >
        <BaseSwitch.Thumb className="size-[14px] rounded-full bg-white shadow-[0_1px_2px_#00000026] transition-transform data-[checked]:translate-x-[14px]" />
      </BaseSwitch.Root>
      {children}
    </label>
  );
}
