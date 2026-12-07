import type { ComponentPropsWithoutRef } from 'react';
import { cn } from '../../lib/cn';

export const INLINE_ACTION_CLASS =
  'inline-flex shrink-0 items-center whitespace-nowrap rounded-xs bg-transparent px-0 text-[13px] leading-[18px] text-text-secondary outline-none transition-colors ' +
  'hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ' +
  'disabled:pointer-events-none disabled:text-text-disabled aria-[current=true]:font-medium aria-[current=true]:text-accent-text';

export function InlineAction({
  className,
  type = 'button',
  ...props
}: Omit<ComponentPropsWithoutRef<'button'>, 'type'> & { type?: 'button' | 'submit' }) {
  return <button type={type} className={cn(INLINE_ACTION_CLASS, className)} {...props} />;
}
