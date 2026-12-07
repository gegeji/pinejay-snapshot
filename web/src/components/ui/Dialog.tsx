import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import type { ComponentProps, ReactNode } from 'react';
import { X } from 'lucide-react';
import { cn } from '../../lib/cn';
import { useMessage } from '../../i18n';
import { message } from '../../../../src/shared/i18n/messages';
import { buttonClass } from './Button';

export type DialogPlacement = 'center' | 'sheet' | 'fullscreen';

const MOTION =
  'transition-[transform,opacity] duration-150 data-[ending-style]:scale-[.98] data-[ending-style]:opacity-0 data-[starting-style]:scale-[.98] data-[starting-style]:opacity-0';

const PLACEMENT: Record<DialogPlacement, string> = {
  center: cn('top-1/2 left-1/2 w-[min(400px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 gap-3 p-5', MOTION),
  sheet: cn(
    'gap-3 p-5 max-md:inset-x-4 max-md:bottom-4 md:top-1/2 md:left-1/2 md:w-[400px] md:-translate-x-1/2 md:-translate-y-1/2',
    MOTION,
  ),
  fullscreen: 'top-1/2 left-1/2 h-[92vh] w-[94vw] -translate-x-1/2 -translate-y-1/2 p-4',
};

const SCRIM: Record<DialogPlacement, string> = {
  center: 'bg-scrim',
  sheet: 'bg-scrim',
  fullscreen: 'bg-black/60',
};

export function Dialog({
  open = true,
  onClose,
  dismissible = true,
  placement = 'center',
  ariaLabel,
  className,
  backdropTestId,
  popupData,
  children,
}: {
  open?: boolean;
  onClose: () => void;
  dismissible?: boolean;
  placement?: DialogPlacement;
  ariaLabel?: string;
  className?: string;
  backdropTestId?: string;
  popupData?: Record<string, string | undefined>;
  children: ReactNode;
}) {
  return (
    <BaseDialog.Root open={open} onOpenChange={(next) => !next && dismissible && onClose()}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop
          data-testid={backdropTestId}
          data-scrim={placement === 'fullscreen' ? 'viewer' : 'token'}
          className={cn(
            'fixed inset-0 z-40 transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0',
            SCRIM[placement],
          )}
        />
        <BaseDialog.Popup
          aria-label={ariaLabel}
          {...popupData}
          className={cn(
            'fixed z-50 flex flex-col rounded-lg border border-border bg-surface text-text shadow-[var(--shadow-e2)]',
            PLACEMENT[placement],
            className,
          )}
        >
          {children}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}

type WithClass<T> = Omit<T, 'className'> & { className?: string };

export function DialogTitle({ className, ...props }: WithClass<ComponentProps<typeof BaseDialog.Title>>) {
  return <BaseDialog.Title {...props} className={cn('text-h2 text-text', className)} />;
}

export function DialogDescription({ className, ...props }: WithClass<ComponentProps<typeof BaseDialog.Description>>) {
  return <BaseDialog.Description {...props} className={cn('text-row text-text-secondary', className)} />;
}

export const DialogClose = BaseDialog.Close;

export function DialogCloseButton({
  label,
  className,
  ...props
}: { label?: string; className?: string } & Omit<
  ComponentProps<typeof BaseDialog.Close>,
  'className' | 'children' | 'aria-label'
>) {
  const m = useMessage();
  return (
    <BaseDialog.Close
      {...props}
      aria-label={label ?? m(message('common.close', {}))}
      data-dialog-close=""
      className={buttonClass({ variant: 'ghost', icon: true, className: cn('shrink-0', className) })}
    >
      <X size={16} aria-hidden />
    </BaseDialog.Close>
  );
}

export function DialogActions({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('flex justify-end gap-2 pt-2', className)}>{children}</div>;
}
