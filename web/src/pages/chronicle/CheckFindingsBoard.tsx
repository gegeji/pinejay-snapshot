import { useRef, useState } from 'react';

import { message } from '../../../../src/shared/i18n/messages';
import { buttonClass } from '../../components/ui/Button';
import { Dialog, DialogActions, DialogClose, DialogDescription, DialogTitle } from '../../components/ui/Dialog';
import { TextArea } from '../../components/ui/TextField';
import type { BoardFinding } from '../../hooks/useCheckFindingBoard';
import { useMessage } from '../../i18n';
import { CheckActionError, postCheckAction } from './checkActions';
import { statementTitle } from './ChecksHomeParts';

export function UndoDialog({
  finding,
  onClose,
  onDone,
}: {
  finding: BoardFinding;
  onClose: () => void;
  onDone: () => void;
}) {
  const m = useMessage();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const op = useRef<{ signature: string; id: string } | null>(null);
  const requestId = finding.requestId;
  const ready = reason.trim() !== '' && requestId !== null;
  async function submit() {
    if (!ready || busy) return;
    const signature = JSON.stringify([requestId, reason.trim()]);
    if (!op.current || op.current.signature !== signature) op.current = { signature, id: crypto.randomUUID() };
    setBusy(true);
    setError(null);
    try {
      await postCheckAction(`issues/${requestId}/undo-answer`, {}, op.current.id);
      onDone();
    } catch (e) {
      setError(e instanceof CheckActionError ? e.message : String(e));
      if (e instanceof CheckActionError && e.status >= 400 && e.status < 500) op.current = null;
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      onClose={onClose}
      dismissible={!busy}
      ariaLabel={m(message('chronicleChecks.undo.title', {}))}
      popupData={{ 'data-undo-dialog': '' }}
    >
      <DialogTitle>{m(message('chronicleChecks.undo.title', {}))}</DialogTitle>
      <DialogDescription className="[overflow-wrap:anywhere]">
        {m(message('chronicleChecks.undo.statement', { text: statementTitle(finding, m) }))}
      </DialogDescription>
      <label className="flex flex-col gap-[6px] text-row text-text-secondary">
        {m(message('chronicleChecks.undo.reason', {}))}
        <TextArea value={reason} onChange={(e) => setReason(e.target.value)} disabled={busy} rows={3} />
      </label>
      {error ? (
        <p role="alert" className="text-meta text-danger-text [overflow-wrap:anywhere]" data-undo-error>
          {m(message('chronicleChecks.undo.failed', {}))} <span className="font-mono">{error}</span>
        </p>
      ) : null}
      <DialogActions>
        <DialogClose disabled={busy} className={buttonClass({ variant: 'ghost' })}>
          {m(message('chronicleChecks.action.cancel', {}))}
        </DialogClose>
        <button
          type="button"
          disabled={!ready || busy}
          onClick={() => void submit()}
          className={buttonClass({ variant: 'primary' })}
        >
          {m(message('chronicleChecks.undo.confirm', {}))}
        </button>
      </DialogActions>
    </Dialog>
  );
}
