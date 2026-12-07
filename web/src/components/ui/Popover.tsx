import type { ReactElement, ReactNode, RefObject } from 'react';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { cn } from '../../lib/cn';
import { MENU_SURFACE } from './Menu';

export function Popover({
  open,
  onOpenChange,
  trigger,
  disabled,
  initialFocus,
  align = 'start',
  className,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement;
  disabled?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
  align?: 'start' | 'center' | 'end';
  className?: string;
  children: ReactNode;
}) {
  return (
    <BasePopover.Root open={open} onOpenChange={onOpenChange}>
      <BasePopover.Trigger disabled={disabled} render={trigger} />
      <BasePopover.Portal>
        <BasePopover.Positioner align={align} sideOffset={4} className="z-50">
          <BasePopover.Popup initialFocus={initialFocus} className={cn(MENU_SURFACE, className)}>
            {children}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
