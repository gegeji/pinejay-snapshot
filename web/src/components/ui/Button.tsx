import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { cn } from '../../lib/cn';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'danger-confirm' | 'ghost';
export type ButtonSize = 'md' | 'sm';

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary: 'btn-primary',
  secondary: 'btn-secondary',
  danger: 'btn-danger',
  'danger-confirm': 'btn-danger-solid',
  ghost: 'btn-ghost',
};

export function buttonClass({
  variant = 'secondary',
  size = 'md',
  icon = false,
  className,
}: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: boolean;
  className?: string;
} = {}): string {
  return cn('btn', VARIANT_CLASS[variant], size === 'sm' && 'btn-sm', icon && 'btn-icon', className);
}

export function Button({
  variant = 'secondary',
  size = 'md',
  icon = false,
  busy = false,
  type = 'button',
  disabled,
  className,
  children,
  onClick,
  ...props
}: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: boolean;
  busy?: boolean;
  children?: ReactNode;
} & Omit<ComponentPropsWithoutRef<'button'>, 'children'>) {
  return (
    <button
      type={type}
      disabled={disabled}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onClick={busy ? undefined : onClick}
      className={buttonClass({ variant, size, icon, className })}
      {...props}
    >
      {busy ? <Loader2 size={14} aria-hidden className="shrink-0 animate-spin" /> : null}
      {children}
    </button>
  );
}
