import { Dialog } from '@base-ui/react/dialog';
import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { DialogCloseButton } from './Dialog';

export function Drawer({
  open,
  onClose,
  children,
  title,
  width = 360,
  banner,
  loading,
  error,
  entityChain,
  ariaLabel,
  titleAdornment,
  titleClassName,
  footer,
  fullScreenNarrow = false,
  modal = true,
  header,
  bodyClassName,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  title?: string;
  width?: number;
  banner?: ReactNode;
  loading?: boolean;
  error?: boolean;
  entityChain?: string;
  ariaLabel?: string;
  titleAdornment?: ReactNode;
  titleClassName?: string;
  footer?: ReactNode;
  fullScreenNarrow?: boolean;
  modal?: boolean;
  header?: ReactNode;
  bodyClassName?: string;
}) {
  return (
    <Dialog.Root open={open} modal={modal} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <Dialog.Portal>
        {modal ? (
          <Dialog.Backdrop
            data-testid="drawer-backdrop"
            className="fixed inset-0 z-40 bg-scrim transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0"
          />
        ) : null}
        <Dialog.Popup
          aria-label={ariaLabel ?? title ?? 'Drawer'}
          aria-busy={loading ? 'true' : undefined}
          data-loading={loading ? 'true' : undefined}
          data-error={error ? 'true' : undefined}
          data-entity-chain={entityChain}
          data-drawer
          style={{ width }}
          className={cn(
            'fixed inset-y-0 right-0 z-50 flex max-md:bottom-[calc(70px+env(safe-area-inset-bottom))] max-w-[100vw] flex-col overflow-hidden rounded-l-[12px] bg-surface',
            'transition-[transform,opacity] duration-150 ease-out data-[ending-style]:translate-x-full data-[starting-style]:translate-x-full data-[ending-style]:opacity-80',
            fullScreenNarrow && 'max-md:bottom-0 max-md:z-[70] max-md:!w-full max-md:rounded-none',
            !modal &&
              'rounded-none border-l border-border shadow-[-10px_0_30px_#18181b1f] dark:shadow-[-10px_0_34px_#00000073]',
          )}
        >
          {header}
          {banner ? <div className="px-4 pt-4 text-caption text-text-muted">{banner}</div> : null}
          {title ? (
            <header className="flex min-h-12 items-center justify-between gap-3 px-4 py-2 text-body">
              <div className="flex min-w-0 items-center gap-[10px]">
                {titleAdornment}
                <Dialog.Title
                  className={cn(
                    'min-w-0 [overflow-wrap:anywhere]',
                    titleClassName ?? 'text-[14px] font-semibold leading-[20px] text-text',
                  )}
                >
                  {title}
                </Dialog.Title>
              </div>
              <DialogCloseButton />
            </header>
          ) : null}
          <div className={cn('flex-1 overflow-y-auto overscroll-contain', bodyClassName ?? 'px-4 pb-4')}>
            {children}
          </div>
          {footer ? (
            <footer className="border-t border-border px-4 py-3 text-meta text-text-muted">{footer}</footer>
          ) : null}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
