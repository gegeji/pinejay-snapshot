import { useState } from 'react';
import { Link } from 'react-router-dom';

import { message } from '../../../../src/shared/i18n/messages';
import { Button } from '../../components/ui/Button';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { EmptyState, ErrorState, Notice, Skeleton } from '../../components/ui/Notice';
import { useIsNarrow } from '../../components/ui/PageScaffold';
import { Panel, PanelSection } from '../../components/ui/Panel';
import { Pill } from '../../components/ui/Pill';
import { StatusDot, type StatusTone } from '../../components/ui/StatusDot';
import { useWikiHandoffs, writeWiki, type WikiHandoffBoardRow } from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { fragmentHref } from '../chronicle/statementRead';
import { wikiDate } from './wikiFormat';

const STATUS: Record<
  WikiHandoffBoardRow['status'],
  {
    tone: StatusTone;
    key:
      | 'wiki.handoff.statusHeld'
      | 'wiki.handoff.statusReleased'
      | 'wiki.handoff.statusWritten'
      | 'wiki.handoff.statusDropped'
      | 'wiki.handoff.statusRevoked';
  }
> = {
  held: { tone: 'warning', key: 'wiki.handoff.statusHeld' },
  released: { tone: 'info', key: 'wiki.handoff.statusReleased' },
  written: { tone: 'positive', key: 'wiki.handoff.statusWritten' },
  dropped: { tone: 'idle', key: 'wiki.handoff.statusDropped' },
  revoked: { tone: 'idle', key: 'wiki.handoff.statusRevoked' },
};

type Action = 'release' | 'drop' | 'revoke' | 'release-all' | 'drop-all';
type Confirm = { kind: 'revoke'; row: WikiHandoffBoardRow } | { kind: 'drop-all' } | null;

const ACTION_CLASS =
  'focus-ring rounded-[3px] text-[13px] font-medium leading-[20px] disabled:cursor-not-allowed disabled:opacity-50';

export function HandoffChecklist() {
  const m = useMessage();
  const narrow = useIsNarrow();
  const handoffs = useWikiHandoffs();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const view = handoffs.data;
  if (view && view.mode === 'off') return null;
  if (!view && !handoffs.error) return <Skeleton label={m(message('wiki.handoff.title', {}))} />;

  const act = async (action: Action, keys?: readonly string[]) => {
    setBusy(true);
    setFailed(false);
    try {
      await writeWiki('POST', `chronicle-handoffs/${action}`, keys ? { keys } : {});
      handoffs.refresh();
      setConfirm(null);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const ask = (next: Confirm) => {
    setFailed(false);
    setConfirm(next);
  };
  const cancel = () => {
    setFailed(false);
    setConfirm(null);
  };
  const confirmError = failed ? m(message('wiki.lody.failed', {})) : undefined;

  const rows = view?.rows ?? [];
  const verifiedHeld = rows.some((row) => row.status === 'held' && row.sourceVerified);
  const held = view?.held ?? 0;
  const source = (row: WikiHandoffBoardRow) => (
    <span className="flex flex-wrap items-center gap-x-[12px] gap-y-[2px] text-[12px] leading-[16px] text-text-muted">
      <span>
        {row.origin === 'external'
          ? m(message('wiki.handoff.sourceLody', { title: row.sourceLabel }))
          : row.sourceLabel}
      </span>
      {row.fragmentId !== null ? (
        <Link to={fragmentHref(row.fragmentId)} className="text-link hover:underline">
          {m(message('wiki.handoff.fragment', { id: row.fragmentId }))}
        </Link>
      ) : null}
      {!row.sourceVerified ? (
        <Pill sev="warn" className="rounded-[6px] px-[6px] py-0 text-[11px] leading-[18px]">
          {m(message('wiki.handoff.unverified', {}))}
        </Pill>
      ) : null}
    </span>
  );
  const status = (row: WikiHandoffBoardRow) => (
    <StatusDot tone={STATUS[row.status].tone}>{m(message(STATUS[row.status].key, {}))}</StatusDot>
  );
  const actions = (row: WikiHandoffBoardRow) => (
    <span className="flex justify-end gap-[16px]">
      {row.status === 'held' ? (
        <>
          <button
            type="button"
            disabled={busy}
            onClick={() => void act('drop', [row.sourceKey])}
            className={`${ACTION_CLASS} text-text-secondary hover:text-text`}
          >
            {m(message('wiki.handoff.drop', {}))}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void act('release', [row.sourceKey])}
            className={`${ACTION_CLASS} text-accent-text hover:underline`}
          >
            {m(message('wiki.handoff.release', {}))}
          </button>
        </>
      ) : null}
      {row.status === 'written' ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => ask({ kind: 'revoke', row })}
          className={`${ACTION_CLASS} text-danger-text hover:underline`}
        >
          {m(message('wiki.handoff.revoke', {}))}
        </button>
      ) : null}
    </span>
  );
  const words = (row: WikiHandoffBoardRow) => (
    <span className="text-[13px] leading-[20px] text-text">{m(message('wiki.handoff.quote', { text: row.text }))}</span>
  );

  const list =
    rows.length === 0 ? (
      <EmptyState title={m(message('wiki.handoff.empty', {}))} />
    ) : narrow ? (
      <Panel className="flex flex-col p-[4px]">
        {rows.map((row) => (
          <div key={row.sourceKey} data-handoff={row.status} className="flex flex-col gap-[4px] px-[12px] py-[10px]">
            <div className="flex items-center gap-[10px]">
              <span className="flex-1 text-[12px] leading-[16px] text-text-muted">{wikiDate(row.saidAt, m)}</span>
              <span className="shrink-0">{status(row)}</span>
            </div>
            {words(row)}
            {source(row)}
            <span className="text-[12px] leading-[18px] text-text-secondary">{row.note}</span>
            <div className="pt-[2px]">{actions(row)}</div>
          </div>
        ))}
      </Panel>
    ) : (
      <Panel className="flex flex-col p-[4px]">
        <div className="flex items-center gap-[16px] px-[12px] py-[8px] text-[12px] leading-[16px] text-text-muted">
          <span className="w-[96px] shrink-0">{m(message('wiki.handoff.colSaidAt', {}))}</span>
          <span className="flex-1">{m(message('wiki.handoff.colText', {}))}</span>
          <span className="w-[240px] shrink-0">{m(message('wiki.handoff.colNote', {}))}</span>
          <span className="w-[80px] shrink-0">{m(message('wiki.handoff.colStatus', {}))}</span>
          <span className="w-[96px] shrink-0" />
        </div>
        {rows.map((row) => (
          <div
            key={row.sourceKey}
            data-handoff={row.status}
            className="flex items-start gap-[16px] px-[12px] py-[10px]"
          >
            <span className="w-[96px] shrink-0 text-[12px] leading-[20px] text-text-muted">
              {wikiDate(row.saidAt, m)}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-[2px]">
              {words(row)}
              {source(row)}
            </span>
            <span className="w-[240px] shrink-0 text-[12px] leading-[20px] text-text-secondary">{row.note}</span>
            <span className="w-[80px] shrink-0 text-[12px] leading-[20px]">{status(row)}</span>
            <span className="w-[96px] shrink-0">{actions(row)}</span>
          </div>
        ))}
      </Panel>
    );

  return (
    <PanelSection
      data-lody-handoffs
      title={m(message('wiki.handoff.title', {}))}
      count={held > 0 ? m(message('wiki.handoff.held', { n: held })) : undefined}
      action={
        held > 0 ? (
          <div className="flex shrink-0 justify-end gap-[8px]">
            <Button onClick={() => ask({ kind: 'drop-all' })} disabled={busy}>
              {m(message('wiki.handoff.dropAll', {}))}
            </Button>
            <Button variant="primary" onClick={() => void act('release-all')} busy={busy} disabled={!verifiedHeld}>
              {m(message('wiki.handoff.releaseAll', {}))}
            </Button>
          </div>
        ) : undefined
      }
    >
      {failed && !confirm ? <Notice tone="error">{m(message('wiki.lody.failed', {}))}</Notice> : null}
      {handoffs.error && !view ? <ErrorState title={m(message('wiki.handoff.readFailed', {}))} /> : list}
      {confirm?.kind === 'revoke' ? (
        <ConfirmDialog
          title={m(message('wiki.handoff.revokeTitle', {}))}
          ariaLabel={m(message('wiki.handoff.revokeTitle', {}))}
          description={m(message('wiki.handoff.revokeBody', {}))}
          confirmLabel={m(message('wiki.handoff.revoke', {}))}
          busy={busy}
          error={confirmError}
          onConfirm={() => void act('revoke', [confirm.row.sourceKey])}
          onCancel={cancel}
        />
      ) : null}
      {confirm?.kind === 'drop-all' ? (
        <ConfirmDialog
          title={m(message('wiki.handoff.dropAllTitle', {}))}
          ariaLabel={m(message('wiki.handoff.dropAllTitle', {}))}
          description={m(message('wiki.handoff.dropAllBody', { n: held }))}
          confirmLabel={m(message('wiki.handoff.dropAll', {}))}
          busy={busy}
          error={confirmError}
          onConfirm={() => void act('drop-all')}
          onCancel={cancel}
        />
      ) : null}
    </PanelSection>
  );
}
