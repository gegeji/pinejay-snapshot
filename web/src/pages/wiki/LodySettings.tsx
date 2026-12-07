import { useState } from 'react';
import { Link } from 'react-router-dom';

import { message } from '../../../../src/shared/i18n/messages';
import { Button } from '../../components/ui/Button';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { EmptyState, ErrorState, Notice, Skeleton } from '../../components/ui/Notice';
import { PageBody, PageHeader, PageScaffold, useIsNarrow } from '../../components/ui/PageScaffold';
import { Panel, PanelSection } from '../../components/ui/Panel';
import { StatusDot, type StatusTone } from '../../components/ui/StatusDot';
import { StatusGlyph } from '../../components/ui/StatusGlyph';
import { formatClockTime, formatDayTime, parseRuntimeTimestamp } from '../../lib/format';
import {
  useWikiLodyIngests,
  useWikiLodyTokens,
  writeWiki,
  type WikiLodyIngestView,
  type WikiLodyTokenView,
} from '../../hooks/useWiki';
import { useLocale, useMessage } from '../../i18n';
import { HandoffChecklist } from './HandoffChecklist';
import { wikiDate, wikiPagePath } from './wikiFormat';

const STATUS: Record<
  WikiLodyIngestView['status'],
  {
    tone: StatusTone;
    key:
      | 'wiki.lody.statusQueued'
      | 'wiki.lody.statusRunning'
      | 'wiki.lody.statusDone'
      | 'wiki.lody.statusFailed'
      | 'wiki.lody.statusReverted';
  }
> = {
  queued: { tone: 'idle', key: 'wiki.lody.statusQueued' },
  running: { tone: 'info', key: 'wiki.lody.statusRunning' },
  done: { tone: 'positive', key: 'wiki.lody.statusDone' },
  failed: { tone: 'danger', key: 'wiki.lody.statusFailed' },
  stopped: { tone: 'danger', key: 'wiki.lody.statusFailed' },
  reverted: { tone: 'idle', key: 'wiki.lody.statusReverted' },
};

type Confirm = { kind: 'revoke'; token: WikiLodyTokenView } | { kind: 'undo'; ingest: WikiLodyIngestView } | null;

function useWhen() {
  const m = useMessage();
  const locale = useLocale();
  return (iso: string) => {
    const date = parseRuntimeTimestamp(iso);
    if (!date) return iso;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const day = new Date(date);
    day.setHours(0, 0, 0, 0);
    return today.getTime() - day.getTime() <= 86_400_000 ? formatDayTime(iso, new Date(), locale) : wikiDate(iso, m);
  };
}

function TokenPanel({
  token,
  issued,
  busy,
  onIssue,
  onRevoke,
  onSaved,
}: {
  token: WikiLodyTokenView | null;
  issued: string | null;
  busy: boolean;
  onIssue: () => void;
  onRevoke: () => void;
  onSaved: () => void;
}) {
  const m = useMessage();
  const narrow = useIsNarrow();
  const [copied, setCopied] = useState(false);
  if (issued) {
    return (
      <div
        data-lody-secret
        className="flex flex-wrap items-center gap-[10px] rounded-md bg-warning-soft px-[14px] py-[12px] max-md:flex-col max-md:items-stretch"
      >
        <span className="flex shrink-0 items-center gap-[10px]">
          <StatusGlyph level="warn" />
          <span className="text-[13px] font-semibold leading-[20px] text-text">
            {m(message('wiki.lody.secretTitle', {}))}
          </span>
        </span>
        <code className="flex h-[32px] min-w-0 flex-1 items-center overflow-hidden text-ellipsis whitespace-nowrap rounded-sm border border-border bg-surface px-[12px] font-mono text-[12px] leading-[16px] text-text">
          {issued}
        </code>
        <div className="flex justify-end gap-[8px]">
          <Button onClick={() => void navigator.clipboard?.writeText(issued).then(() => setCopied(true))}>
            {m(message(copied ? 'wiki.lody.copied' : 'wiki.lody.copy', {}))}
          </Button>
          <Button variant="primary" onClick={onSaved}>
            {m(message('wiki.lody.saved', {}))}
          </Button>
        </div>
      </div>
    );
  }
  const actions = token ? (
    <div className="flex shrink-0 justify-end gap-[8px]">
      <Button variant="danger" onClick={onRevoke} disabled={busy}>
        {m(message('wiki.lody.revoke', {}))}
      </Button>
      <Button variant="primary" onClick={onIssue} busy={busy}>
        {m(message('wiki.lody.reissue', {}))}
      </Button>
    </div>
  ) : (
    <div className="flex shrink-0 justify-end">
      <Button variant="primary" onClick={onIssue} busy={busy}>
        {m(message('wiki.lody.issue', {}))}
      </Button>
    </div>
  );
  return (
    <Panel
      data-lody-token
      className={
        narrow ? 'flex flex-col gap-[12px] px-[16px] py-[14px]' : 'flex items-center gap-[16px] px-[20px] py-[16px]'
      }
    >
      <div className="flex min-w-0 flex-1 flex-col gap-[4px]">
        <div className="flex items-center gap-[10px]">
          <span className="text-[14px] font-semibold leading-[20px] text-text">{token?.label ?? 'Lody'}</span>
          <StatusDot tone={token ? 'positive' : 'idle'}>
            {m(message(token ? 'wiki.lody.active' : 'wiki.lody.none', {}))}
          </StatusDot>
        </div>
        {token ? (
          <span className="text-[12px] leading-[16px] text-text-muted">
            {token.lastUsedAt
              ? m(
                  message('wiki.lody.issuedUsed', {
                    issued: wikiDate(token.createdAt, m),
                    used: formatClockTime(token.lastUsedAt),
                  }),
                )
              : m(message('wiki.lody.issuedOn', { issued: wikiDate(token.createdAt, m) }))}
          </span>
        ) : null}
      </div>
      {actions}
    </Panel>
  );
}

function Pages({ ingest }: { ingest: WikiLodyIngestView }) {
  const m = useMessage();
  if (ingest.status === 'failed' || ingest.status === 'stopped') {
    return (
      <span className="text-[13px] leading-[18px] text-text-muted">
        {m(message(ingest.error === 'deadline' ? 'wiki.lody.timedOut' : 'wiki.lody.notWritten', {}))}
      </span>
    );
  }
  if (ingest.status === 'reverted') {
    const gone = ingest.pagesCreated.map((page) => page.title).join(m(message('wiki.side.listJoin', {})));
    return (
      <span className="text-[13px] leading-[18px] text-text-muted">
        {gone ? m(message('wiki.lody.deleted', { pages: gone })) : m(message('wiki.lody.statusReverted', {}))}
      </span>
    );
  }
  return (
    <span className="flex flex-col gap-[2px]">
      {ingest.pagesCreated.map((page) => (
        <Link
          key={page.pageId}
          to={wikiPagePath(page.pageId)}
          className="text-[13px] leading-[18px] text-link hover:underline"
        >
          {m(message('wiki.lody.created', { title: page.title }))}
        </Link>
      ))}
      {ingest.pagesUpdated.map((page) => (
        <Link
          key={page.pageId}
          to={wikiPagePath(page.pageId)}
          className="text-[13px] leading-[18px] text-link hover:underline"
        >
          {m(message('wiki.lody.updated', { title: page.title }))}
        </Link>
      ))}
    </span>
  );
}

function IngestRows({
  ingests,
  onUndo,
}: {
  ingests: readonly WikiLodyIngestView[];
  onUndo: (ingest: WikiLodyIngestView) => void;
}) {
  const m = useMessage();
  const narrow = useIsNarrow();
  const when = useWhen();
  const status = (ingest: WikiLodyIngestView) => (
    <StatusDot tone={STATUS[ingest.status].tone}>{m(message(STATUS[ingest.status].key, {}))}</StatusDot>
  );
  const undo = (ingest: WikiLodyIngestView) =>
    ingest.status === 'done' ? (
      <button
        type="button"
        onClick={() => onUndo(ingest)}
        className="focus-ring rounded-[3px] text-[13px] leading-[18px] text-text-secondary hover:text-text"
      >
        {m(message('wiki.lody.undo', {}))}
      </button>
    ) : null;
  const session = (ingest: WikiLodyIngestView) => (
    <>
      <span className="text-[13px] leading-[18px] text-text">{ingest.sessionTitle}</span>
      <span className="text-[12px] leading-[16px] text-text-muted">
        {m(message('wiki.lody.quote', { text: ingest.request }))}
      </span>
    </>
  );
  if (narrow) {
    return (
      <Panel className="flex flex-col p-[4px]">
        {ingests.map((ingest) => (
          <div
            key={ingest.ingestId}
            data-lody-ingest={ingest.status}
            className="flex flex-col gap-[4px] px-[12px] py-[10px]"
          >
            <div className="flex items-center gap-[10px]">
              <span className="flex-1 text-[12px] leading-[16px] text-text-muted">{when(ingest.queuedAt)}</span>
              <span className="w-[64px] shrink-0">{status(ingest)}</span>
            </div>
            {session(ingest)}
            <div className="flex items-end gap-[10px] pt-[2px]">
              <div className="min-w-0 flex-1">
                <Pages ingest={ingest} />
              </div>
              <span className="w-[64px] shrink-0">{undo(ingest)}</span>
            </div>
          </div>
        ))}
      </Panel>
    );
  }
  return (
    <Panel className="flex flex-col p-[4px]">
      <div className="flex items-center gap-[16px] px-[12px] py-[8px] text-[12px] leading-[16px] text-text-muted">
        <span className="w-[96px] shrink-0">{m(message('wiki.lody.colTime', {}))}</span>
        <span className="flex-1">{m(message('wiki.lody.colSession', {}))}</span>
        <span className="w-[80px] shrink-0">{m(message('wiki.lody.colStatus', {}))}</span>
        <span className="w-[240px] shrink-0">{m(message('wiki.lody.colPages', {}))}</span>
        <span className="w-[40px] shrink-0" />
      </div>
      {ingests.map((ingest) => (
        <div
          key={ingest.ingestId}
          data-lody-ingest={ingest.status}
          className="flex items-start gap-[16px] rounded-sm px-[12px] py-[10px]"
        >
          <span className="w-[96px] shrink-0 text-[13px] leading-[18px] text-text-muted">{when(ingest.queuedAt)}</span>
          <span className="flex min-w-0 flex-1 flex-col gap-[2px]">{session(ingest)}</span>
          <span className="w-[80px] shrink-0">{status(ingest)}</span>
          <span className="w-[240px] shrink-0">
            <Pages ingest={ingest} />
          </span>
          <span className="w-[40px] shrink-0 text-right">{undo(ingest)}</span>
        </div>
      ))}
    </Panel>
  );
}

export function LodySettings() {
  const m = useMessage();
  const tokens = useWikiLodyTokens();
  const ingests = useWikiLodyIngests();
  const [issued, setIssued] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = tokens.data?.tokens.find((token) => !token.revokedAt) ?? null;
  const list = ingests.data?.ingests ?? null;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setFailed(false);
    try {
      await action();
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
  const issue = () =>
    run(async () => {
      const result = await writeWiki<{ secret: string }>('POST', 'external/tokens', {});
      setIssued(result.secret);
      tokens.refresh();
    });
  const revoke = (token: WikiLodyTokenView) =>
    run(async () => {
      await writeWiki('POST', `external/tokens/${encodeURIComponent(token.id)}/revoke`, {});
      tokens.refresh();
    });
  const undo = (ingest: WikiLodyIngestView) =>
    run(async () => {
      await writeWiki('POST', `external/ingests/${encodeURIComponent(ingest.ingestId)}/undo`, {});
      ingests.refresh();
    });

  const join = m(message('wiki.side.listJoin', {}));
  const undoDescription = (ingest: WikiLodyIngestView) =>
    [
      ingest.pagesCreated.length
        ? m(message('wiki.lody.undoDelete', { pages: ingest.pagesCreated.map((page) => `“${page.title}”`).join(join) }))
        : null,
      ingest.pagesUpdated.length
        ? m(message('wiki.lody.undoRevert', { pages: ingest.pagesUpdated.map((page) => `“${page.title}”`).join(join) }))
        : null,
    ]
      .filter(Boolean)
      .join(m(message('wiki.side.partJoin', {}))) + m(message('wiki.lody.period', {}));

  return (
    <PageScaffold data-view="wiki-lody">
      <PageHeader eyebrow={m(message('wiki.title', {}))} title={m(message('wiki.lody.title', {}))} />
      <PageBody>
        <div className="flex flex-col gap-[24px]">
          {failed && !confirm ? <Notice tone="error">{m(message('wiki.lody.failed', {}))}</Notice> : null}
          <PanelSection title={m(message('wiki.lody.token', {}))}>
            {tokens.data ? (
              <TokenPanel
                token={active}
                issued={issued}
                busy={busy}
                onIssue={() => void issue()}
                onRevoke={() => active && ask({ kind: 'revoke', token: active })}
                onSaved={() => setIssued(null)}
              />
            ) : tokens.error ? (
              <ErrorState title={m(message('wiki.lody.readFailed', {}))} />
            ) : (
              <Skeleton label={m(message('wiki.lody.token', {}))} />
            )}
          </PanelSection>
          <PanelSection title={m(message('wiki.lody.ingests', {}))} count={list?.length}>
            {list === null ? (
              ingests.error ? (
                <ErrorState title={m(message('wiki.lody.readFailed', {}))} />
              ) : (
                <Skeleton label={m(message('wiki.lody.ingests', {}))} />
              )
            ) : list.length === 0 ? (
              <EmptyState title={m(message('wiki.lody.noIngests', {}))} />
            ) : (
              <IngestRows ingests={list} onUndo={(ingest) => ask({ kind: 'undo', ingest })} />
            )}
          </PanelSection>
          <HandoffChecklist />
        </div>
      </PageBody>
      {confirm?.kind === 'revoke' ? (
        <ConfirmDialog
          title={m(message('wiki.lody.revokeTitle', {}))}
          ariaLabel={m(message('wiki.lody.revokeTitle', {}))}
          description={m(message('wiki.lody.revokeBody', {}))}
          confirmLabel={m(message('wiki.lody.revoke', {}))}
          busy={busy}
          error={confirmError}
          onConfirm={() => void revoke(confirm.token)}
          onCancel={cancel}
        />
      ) : null}
      {confirm?.kind === 'undo' ? (
        <ConfirmDialog
          title={m(message('wiki.lody.undoTitle', {}))}
          ariaLabel={m(message('wiki.lody.undoTitle', {}))}
          description={undoDescription(confirm.ingest)}
          confirmLabel={m(message('wiki.lody.undoConfirm', {}))}
          busy={busy}
          error={confirmError}
          onConfirm={() => void undo(confirm.ingest)}
          onCancel={cancel}
        />
      ) : null}
    </PageScaffold>
  );
}
