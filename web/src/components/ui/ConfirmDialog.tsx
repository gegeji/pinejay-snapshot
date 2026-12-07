import type { ReactNode } from 'react';
import { useMessage } from '../../i18n';
import { Button, buttonClass } from './Button';
import { Dialog, DialogActions, DialogClose, DialogDescription, DialogTitle } from './Dialog';

export function ConfirmDialog({
  open = true,
  title,
  description,
  ariaLabel,
  confirmLabel,
  busy,
  error,
  tone = 'danger',
  onConfirm,
  onCancel,
  rootData,
  confirmData,
}: {
  open?: boolean;
  title: string;
  description: ReactNode;
  ariaLabel: string;
  confirmLabel: string;
  busy?: boolean;
  error?: ReactNode;
  tone?: 'danger' | 'accent';
  onConfirm: () => void;
  onCancel: () => void;
  rootData?: Record<string, string>;
  confirmData?: Record<string, string>;
}) {
  const m = useMessage();
  return (
    <Dialog open={open} onClose={onCancel} dismissible={!busy} ariaLabel={ariaLabel} popupData={rootData}>
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription className="whitespace-pre-wrap [overflow-wrap:anywhere]">{description}</DialogDescription>
      {error ? (
        <p role="alert" data-confirm-error="" className="text-row text-danger-text [overflow-wrap:anywhere]">
          {error}
        </p>
      ) : null}
      <DialogActions>
        <DialogClose disabled={busy} className={buttonClass({ variant: 'ghost' })}>
          {m({ key: 'common.cancel', params: {} })}
        </DialogClose>
        <Button
          {...confirmData}
          variant={tone === 'danger' ? 'danger-confirm' : 'primary'}
          busy={busy}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
