import type { ReactElement, ReactNode } from 'react';
import { Menu as BaseMenu } from '@base-ui/react/menu';
import { Check, ChevronsUpDown } from 'lucide-react';
import { cn } from '../../lib/cn';

const MENU_LAYER = 'z-[80]';

export const MENU_SURFACE =
  'z-50 min-w-[160px] rounded-md bg-surface p-[4px] shadow-[0_0_0_1px_var(--border),var(--menu-shadow)] outline-none';
export const MENU_ITEM =
  'flex min-h-[30px] cursor-default items-center gap-[8px] rounded-xs px-[8px] py-[6px] text-row text-text outline-none ' +
  'data-[highlighted]:bg-hover data-[disabled]:text-text-disabled data-[disabled]:data-[highlighted]:bg-transparent';

const MENU_TRIGGER = cn(
  'inline-flex h-[32px] items-center gap-[6px] whitespace-nowrap rounded-sm bg-surface px-[10px] text-row text-text outline-none',
  'shadow-[inset_0_0_0_1px_var(--border-strong)] hover:shadow-[inset_0_0_0_1px_var(--text-disabled)]',
  'focus-visible:shadow-[inset_0_0_0_2px_var(--accent)] data-[popup-open]:shadow-[inset_0_0_0_2px_var(--accent)]',
  'disabled:bg-inset disabled:text-text-disabled disabled:shadow-[inset_0_0_0_1px_var(--border)]',
);

export function ActionMenu({
  trigger,
  children,
  align = 'end',
}: {
  trigger: ReactElement;
  children: ReactNode;
  align?: 'start' | 'center' | 'end';
}) {
  return (
    <BaseMenu.Root>
      <BaseMenu.Trigger render={trigger} />
      <BaseMenu.Portal>
        <BaseMenu.Positioner className={MENU_LAYER} align={align} sideOffset={4}>
          <BaseMenu.Popup className={MENU_SURFACE}>{children}</BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}

export function ActionMenuItem({
  icon,
  children,
  onClick,
  disabled,
  danger,
}: {
  icon?: ReactNode;
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <BaseMenu.Item
      onClick={onClick}
      disabled={disabled}
      className={cn(MENU_ITEM, danger && 'text-danger-text data-[disabled]:text-text-disabled')}
    >
      <span className={cn('flex w-[16px] shrink-0 text-text-muted', danger && 'text-danger')}>{icon}</span>
      {children}
    </BaseMenu.Item>
  );
}

export function ActionMenuSeparator() {
  return <BaseMenu.Separator className="my-[2px] h-[4px] border-0 bg-transparent" />;
}

export interface SelectMenuOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

export function SelectMenu<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  className,
}: {
  label: string;
  value: T;
  options: Array<SelectMenuOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
}) {
  const current = options.find((option) => option.value === value);
  return (
    <BaseMenu.Root>
      <BaseMenu.Trigger disabled={disabled} aria-label={label} className={cn(MENU_TRIGGER, className)}>
        <span className={cn('text-meta', disabled ? 'text-text-disabled' : 'text-text-muted')}>{label}</span>
        <span>{current?.label}</span>
        <ChevronsUpDown size={12} aria-hidden className="shrink-0 text-text-muted" />
      </BaseMenu.Trigger>
      <BaseMenu.Portal>
        <BaseMenu.Positioner className={MENU_LAYER} align="start" sideOffset={6}>
          <BaseMenu.Popup className={MENU_SURFACE}>
            <BaseMenu.RadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
              {options.map((option) => (
                <BaseMenu.RadioItem
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  className={cn(
                    MENU_ITEM,
                    'data-[checked]:bg-nav-current data-[checked]:font-semibold data-[checked]:text-accent-text',
                  )}
                >
                  <span className="flex w-[14px] shrink-0">
                    <BaseMenu.RadioItemIndicator className="flex">
                      <Check size={12} aria-hidden />
                    </BaseMenu.RadioItemIndicator>
                  </span>
                  {option.label}
                </BaseMenu.RadioItem>
              ))}
            </BaseMenu.RadioGroup>
          </BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}

export interface CheckboxMenuOption<T extends string> {
  value: T;
  label: string;
  count?: string;
  danger?: boolean;
}

export function CheckboxMenu<T extends string>({
  label,
  noneLabel,
  separator,
  value,
  options,
  onChange,
  className,
}: {
  label: string;
  noneLabel: string;
  separator: string;
  value: readonly T[];
  options: Array<CheckboxMenuOption<T>>;
  onChange: (value: T[]) => void;
  className?: string;
}) {
  const chosen = options.filter((option) => value.includes(option.value));
  return (
    <BaseMenu.Root>
      <BaseMenu.Trigger aria-label={label} className={cn(MENU_TRIGGER, className)}>
        <span className="text-meta text-text-muted">{label}</span>
        <span className="min-w-0 truncate">
          {chosen.length ? chosen.map((option) => option.label).join(separator) : noneLabel}
        </span>
        <ChevronsUpDown size={12} aria-hidden className="shrink-0 text-text-muted" />
      </BaseMenu.Trigger>
      <BaseMenu.Portal>
        <BaseMenu.Positioner className={MENU_LAYER} align="start" sideOffset={6}>
          <BaseMenu.Popup className={cn(MENU_SURFACE, 'w-[260px]')}>
            {options.map((option) => (
              <BaseMenu.CheckboxItem
                key={option.value}
                checked={value.includes(option.value)}
                closeOnClick={false}
                onCheckedChange={(checked) =>
                  onChange(
                    checked
                      ? options
                          .map((entry) => entry.value)
                          .filter((entry) => entry === option.value || value.includes(entry))
                      : value.filter((entry) => entry !== option.value),
                  )
                }
                className={cn(MENU_ITEM, 'group')}
              >
                <span
                  aria-hidden
                  className={cn(
                    'flex size-[14px] shrink-0 items-center justify-center rounded-[3px] shadow-[inset_0_0_0_1px_var(--text-disabled)]',
                    'group-data-[checked]:bg-accent-text group-data-[checked]:shadow-none',
                  )}
                >
                  <BaseMenu.CheckboxItemIndicator className="flex text-on-accent">
                    <Check size={10} strokeWidth={3.5} aria-hidden />
                  </BaseMenu.CheckboxItemIndicator>
                </span>
                <span className={cn('min-w-0 grow', option.danger && 'text-danger-text')}>{option.label}</span>
                {option.count !== undefined ? (
                  <span className="shrink-0 text-meta tabular-nums text-text-muted">{option.count}</span>
                ) : null}
              </BaseMenu.CheckboxItem>
            ))}
          </BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}
