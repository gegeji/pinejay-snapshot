import { useRef, useState } from 'react';
import { EmptyState } from '../../components/ui/Notice';
import { Dialog, DialogActions, DialogDescription, DialogTitle } from '../../components/ui/Dialog';
import { Button, buttonClass } from '../../components/ui/Button';
import { TextArea } from '../../components/ui/TextField';
import { useConfirmationQueue, type PendingConfirmation } from '../../hooks/useApprovalQueue';
import { apiFetch } from '../../lib/apiFetch';
import { cn } from '../../lib/cn';
import { useLocale, useMessage } from '../../i18n';
import { message } from '../../../../src/shared/i18n/messages';

type Reasoned = { kind: 'waive' | 'problem'; row: PendingConfirmation };
type Failure = 'failed' | 'login' | 'changed';

export function SinceText({ value, now = new Date() }: { value: string; now?: Date }) {
  const m = useMessage();
  const locale = useLocale();
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return null;
  if (at.toDateString() === now.toDateString()) {
    const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
    return <>{m(message('development.confirm.sinceToday', { time }))}</>;
  }
  return <>{m(message('development.confirm.sinceDate', { month: at.getMonth() + 1, day: at.getDate() }))}</>;
}

const actionPath = (row: PendingConfirmation, action: 'confirm' | 'waive' | 'problem') =>
  `/api/runtime-board/development/${encodeURIComponent(row.itemId)}/conditions/${encodeURIComponent(row.conditionId)}/${action}`;

export function ConfirmationsPanel({ canDecide }: { canDecide: boolean }) {
  const m = useMessage();
  const queue = useConfirmationQueue();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [asking, setAsking] = useState<Reasoned | null>(null);
  const [reason, setReason] = useState('');
  const rows = queue.data ?? [];

  async function send(row: PendingConfirmation, action: 'confirm' | 'waive' | 'problem', text?: string) {
    if (inFlight.current || !canDecide) return;
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const response = await apiFetch(actionPath(row, action), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(text === undefined ? {} : { reason: text }),
      });
      if (!response.ok) {
        setFailure(
          response.status === 409 ? 'changed' : response.status === 401 || response.status === 403 ? 'login' : 'failed',
        );
        if (response.status === 409) {
          setAsking(null);
          await queue.refresh();
        }
        return;
      }
      setAsking(null);
      await queue.refresh();
    } catch {
      setFailure('failed');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const disabled = busy || !canDecide;
  const openAsk = (kind: Reasoned['kind'], row: PendingConfirmation) => {
    setReason('');
    setFailure(null);
    setAsking({ kind, row });
  };
  return (
    <div data-confirmations className="flex flex-col gap-[12px]">
      {failure && !asking && (
        <p role="alert" className="text-danger-text">
          {m(message(`development.approval.${failure}`, {}))}
        </p>
      )}
      {queue.error && (
        <div role="alert" className="text-danger-text">
          {m(message('development.loadFailed', { error: queue.error.message }))}{' '}
          <button className={buttonClass({ variant: 'secondary' })} onClick={() => void queue.refresh()}>
            {m(message('development.approval.refresh', {}))}
          </button>
        </div>
      )}
      {queue.loading && (
        <p role="status" className="text-text-muted">
          {m(message('development.approval.loading', {}))}
        </p>
      )}
      {!queue.loading && !queue.error && rows.length === 0 && (
        <section className="rounded-lg border border-border bg-surface">
          <EmptyState title={m(message('development.confirm.empty', {}))} />
        </section>
      )}
      {!canDecide && rows.length > 0 && (
        <p className="text-meta text-text-muted">{m(message('development.approval.login', {}))}</p>
      )}
      {rows.length > 0 && (
        <ul className="flex w-full max-w-[920px] flex-col rounded-lg border border-border bg-surface px-[16px] py-[4px]">
          {rows.map((row) => (
            <li
              key={`${row.itemId}:${row.conditionId}`}
              data-confirmation={`${row.itemId}:${row.conditionId}`}
              className="flex flex-wrap items-center gap-x-[16px] gap-y-[8px] border-b border-border py-[10px] last:border-b-0 md:flex-nowrap"
            >
              <div className="flex min-w-0 grow basis-full flex-col gap-[2px] [overflow-wrap:anywhere] md:basis-0">
                <span className="text-[13px] font-semibold leading-[18px] text-text">
                  {row.label || m(message('development.confirm.unknownLabel', {}))}
                </span>
                <span className="text-[13px] leading-[18px] text-text-secondary">{row.text}</span>
              </div>
              <span className="w-[112px] shrink-0 text-[12px] leading-[18px] text-text-muted max-md:hidden">
                <SinceText value={row.since} />
              </span>
              <div className="flex w-[188px] shrink-0 items-center justify-end gap-[6px] max-md:w-full max-md:justify-start">
                <Button size="sm" variant="primary" disabled={disabled} onClick={() => void send(row, 'confirm')}>
                  {m(message('development.confirm.ok', {}))}
                </Button>
                <Button size="sm" disabled={disabled} onClick={() => openAsk('problem', row)}>
                  {m(message('development.confirm.problem', {}))}
                </Button>
                <Button size="sm" variant="ghost" disabled={disabled} onClick={() => openAsk('waive', row)}>
                  {m(message('development.confirm.waive', {}))}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={!!asking} onClose={() => setAsking(null)} dismissible={!busy}>
        <DialogTitle>
          {m(
            message(
              asking?.kind === 'waive' ? 'development.confirm.waiveTitle' : 'development.confirm.problemTitle',
              {},
            ),
          )}
        </DialogTitle>
        <DialogDescription>
          {m(
            message(asking?.kind === 'waive' ? 'development.confirm.waiveHint' : 'development.confirm.problemHint', {}),
          )}
        </DialogDescription>
        <div className="flex flex-col gap-2">
          <label className="block text-[13px] text-text-muted" htmlFor="confirmation-reason">
            {m(message('development.confirm.reason', {}))}
          </label>
          <TextArea
            id="confirmation-reason"
            maxLength={4000}
            value={reason}
            disabled={busy}
            onChange={(event) => setReason(event.target.value)}
            placeholder={m(message('development.confirm.reasonPlaceholder', {}))}
          />
        </div>
        {failure && (
          <p role="alert" className="text-danger-text">
            {m(message(`development.approval.${failure}`, {}))}
          </p>
        )}
        <DialogActions>
          <button className={buttonClass({ variant: 'ghost' })} disabled={busy} onClick={() => setAsking(null)}>
            {m(message('common.cancel', {}))}
          </button>
          <button
            className={cn(buttonClass({ variant: asking?.kind === 'waive' ? 'secondary' : 'primary' }))}
            disabled={busy || !canDecide || !reason.trim()}
            onClick={() => asking && void send(asking.row, asking.kind, reason.trim())}
          >
            {m(
              message(
                asking?.kind === 'waive' ? 'development.confirm.submitWaive' : 'development.confirm.submitProblem',
                {},
              ),
            )}
          </button>
        </DialogActions>
      </Dialog>
    </div>
  );
}
