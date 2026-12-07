import { MarkdownText } from '../components/ui/MarkdownText';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { PageBody, PageHeader, PageScaffold } from '../components/ui/PageScaffold';
import { BackLink } from '../components/ui/BackLink';
import { Dialog, DialogActions, DialogDescription, DialogTitle } from '../components/ui/Dialog';
import { EmptyState, Notice } from '../components/ui/Notice';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../components/ui/TabCount';
import { ConfirmationsPanel } from './development/ConfirmationsPanel';
import { TextLink } from '../components/ui/TextLink';
import { useApprovalQueue, useConfirmationQueue } from '../hooks/useApprovalQueue';
import { WEBSITE_SESSION_PROVIDERS } from '../hooks/useSession';
import { useSessionContext } from '../lib/session-context';
import { apiFetch } from '../lib/apiFetch';
import { cn } from '../lib/cn';
import { formatShortDateTime } from '../lib/format';
import { useLocale, useMessage } from '../i18n';
import { message } from '../../../src/shared/i18n/messages';
import { formatNumber } from '../../../src/shared/i18n/format';
import type { WorkItem } from '../../../src/extensions/development/types';
import { Button, buttonClass } from '../components/ui/Button';
import { TextArea } from '../components/ui/TextField';
import { CopyIdButton } from './development/shared';

function SectionHead({ title, count }: { title: string; count?: number }) {
  const locale = useLocale();
  return (
    <h3 className="mb-[6px] flex items-baseline gap-[6px] text-row font-semibold text-text">
      {title}
      {count ? <TabCount>{formatNumber(count, locale)}</TabCount> : null}
    </h3>
  );
}

export default function DevelopmentApprovalsPage() {
  const m = useMessage();
  const locale = useLocale();
  const session = useSessionContext();
  const [params, setParams] = useSearchParams();
  const view = params.get('view');
  const confirm = view === 'confirmations';
  const processed = view === 'processed';
  const pendingQueue = useApprovalQueue(false);
  const processedQueue = useApprovalQueue(true);
  const confirmationQueue = useConfirmationQueue();
  const result = processed ? processedQueue : pendingQueue;
  const [choice, setChoice] = useState<{ processed: boolean; id: string }>();
  const selectedId = choice?.processed === processed ? choice.id : undefined;
  const setSelectedId = (id: string | undefined) => setChoice(id === undefined ? undefined : { processed, id });
  const [detailOpen, setDetailOpen] = useState(false);
  const [completed, setCompleted] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [rejectTarget, setRejectTarget] = useState<WorkItem | null>(null);
  const [reason, setReason] = useState('');
  const [blockedRequest, setBlockedRequest] = useState<string>();
  const [failure, setFailure] = useState<'failed' | 'login' | null>(null);
  const [notice, setNotice] = useState<{ decision: 'approved' | 'rejected'; id: string } | null>(null);
  const open = (rows: WorkItem[] | null) => (rows ?? []).filter((item) => !completed.includes(item.approval!.id));
  const items = confirm ? [] : processed ? (result.data ?? []) : open(result.data);
  const pendingCount = pendingQueue.data === null ? null : open(pendingQueue.data).length;
  const confirmationCount =
    confirmationQueue.data === null || confirmationQueue.error ? null : confirmationQueue.data.length;
  const processedCount = processedQueue.data === null ? null : processedQueue.data.length;
  const selected = selectedId === undefined ? items[0] : items.find((item) => item.approval?.id === selectedId);
  useEffect(() => {
    if (selectedId === undefined && selected) setSelectedId(selected.approval!.id);
    if (
      rejectTarget &&
      !result.loading &&
      !result.error &&
      !items.some((item) => item.approval?.id === rejectTarget.approval?.id)
    )
      setRejectTarget(null);
  }, [selectedId, selected, rejectTarget, result.loading, result.error, items]);
  const canDecide = session.authenticated && WEBSITE_SESSION_PROVIDERS.includes(session.provider ?? '');
  const disabled = busy || !!result.error || !canDecide || selected?.approval?.id === blockedRequest;
  const displayedFailure = blockedRequest && selected?.approval?.id === blockedRequest ? 'changed' : failure;
  const date = (value: string) => formatShortDateTime(value, locale);

  function changeView(next: 'plans' | 'confirmations' | 'processed') {
    setParams(next === 'plans' ? {} : { view: next });
    setSelectedId(undefined);
    setDetailOpen(false);
    setFailure(null);
  }

  async function decide(item: WorkItem, decision: 'approved' | 'rejected') {
    if (inFlight.current || !item.approval || !canDecide) return;
    const requestId = item.approval.id;
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const response = await apiFetch(`/api/runtime-board/development/${encodeURIComponent(item.id)}/approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, decision, ...(decision === 'rejected' ? { reason } : {}) }),
      });
      if (!response.ok) {
        if (response.status === 409) {
          setBlockedRequest(requestId);
          setRejectTarget(null);
          setFailure(null);
        } else setFailure(response.status === 401 || response.status === 403 ? 'login' : 'failed');
        return;
      }
      setCompleted((ids) => [...ids, requestId]);
      setNotice({ decision, id: item.id });
      setRejectTarget(null);
      setDetailOpen(false);
      await Promise.all([pendingQueue.refresh(), processedQueue.refresh()]);
    } catch {
      setFailure('failed');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const currentView = confirm ? 'confirmations' : processed ? 'processed' : 'plans';
  const tabs = [
    { view: 'plans' as const, label: m(message('development.approval.pending', {})), count: pendingCount },
    { view: 'confirmations' as const, label: m(message('development.confirm.tab', {})), count: confirmationCount },
    { view: 'processed' as const, label: m(message('development.approval.processed', {})), count: processedCount },
  ];
  const decisionButtons = selected && !processed && (
    <>
      <Button
        disabled={disabled}
        onClick={() => {
          setReason('');
          setFailure(null);
          setRejectTarget(selected);
        }}
      >
        {m(message('development.approval.reject', {}))}
      </Button>
      <Button variant="primary" disabled={disabled} onClick={() => void decide(selected, 'approved')}>
        {m(message('development.approval.approve', {}))}
      </Button>
    </>
  );

  return (
    <PageScaffold data-page="development-approvals" className="h-full">
      <main id="main-content" className="flex min-h-0 flex-1 flex-col">
        <PageHeader
          className={cn(detailOpen && selected && 'max-md:hidden')}
          title={m(message('development.approval.title', {}))}
        >
          <nav className="flex gap-[20px]" aria-label={m(message('development.approval.title', {}))}>
            {tabs.map((tab) => (
              <button
                key={tab.view}
                type="button"
                className={cn(TAB_WITH_COUNT, tabClass(currentView === tab.view))}
                aria-current={currentView === tab.view ? 'page' : undefined}
                onClick={() => changeView(tab.view)}
              >
                {tab.label}{' '}
                {tab.count === null ? null : (
                  <TabCount className="ml-[6px]">{formatNumber(tab.count, locale)}</TabCount>
                )}
              </button>
            ))}
          </nav>
        </PageHeader>
        <PageBody className="flex flex-col gap-[16px]">
          {confirm && <ConfirmationsPanel canDecide={canDecide} />}
          {!confirm && notice && (
            <div role="status" className={cn(detailOpen && selected && 'max-md:hidden')}>
              <Notice
                tone="success"
                action={
                  <span className="flex flex-wrap items-center gap-[16px]">
                    <TextLink intent="go" to={`/development/${encodeURIComponent(notice.id)}`}>
                      {m(message('development.approval.details', {}))}
                    </TextLink>
                    <TextLink intent="action" onClick={() => changeView('processed')}>
                      {m(message('development.approval.viewProcessed', {}))}
                    </TextLink>
                  </span>
                }
              >
                {m(
                  message(
                    notice.decision === 'approved' ? 'development.approval.approved' : 'development.approval.rejected',
                    {},
                  ),
                )}
              </Notice>
            </div>
          )}
          {!confirm && displayedFailure && !rejectTarget && (
            <div role="alert" className="flex flex-wrap items-center gap-4 text-danger-text">
              {m(message(`development.approval.${displayedFailure}`, {}))}
              {displayedFailure === 'changed' && (
                <button
                  className={buttonClass({ variant: 'secondary' })}
                  disabled={result.loading}
                  onClick={() => void result.refresh().then(() => setSelectedId(undefined))}
                >
                  {m(message('development.approval.refresh', {}))}
                </button>
              )}
            </div>
          )}
          {!confirm && result.error && (
            <div role="alert" className="text-danger-text">
              {m(message('development.loadFailed', { error: result.error.message }))}{' '}
              <button className={buttonClass({ variant: 'secondary' })} onClick={() => void result.refresh()}>
                {m(message('development.approval.refresh', {}))}
              </button>
            </div>
          )}
          {!confirm && result.loading && (
            <p role="status" className="text-text-muted">
              {m(message('development.approval.loading', {}))}
            </p>
          )}
          {!confirm && !result.loading && !result.error && items.length === 0 && (
            <section className="rounded-lg border border-border bg-surface">
              <EmptyState
                title={m(message(processed ? 'development.approval.emptyProcessed' : 'development.approval.empty', {}))}
                description={processed ? undefined : m(message('development.approval.emptyHint', {}))}
              />
            </section>
          )}
          {items.length > 0 && (
            <div className="flex min-w-0 flex-col overflow-clip rounded-lg border border-border bg-surface md:flex-row md:items-stretch">
              <aside
                className={cn(
                  'flex shrink-0 flex-col gap-[2px] p-[8px] md:w-[340px] md:border-r md:border-border',
                  detailOpen && selected && 'max-md:hidden',
                )}
              >
                <p className="px-[12px] pb-[8px] pt-[6px] text-meta text-text-muted">
                  {processed
                    ? m(message('development.approval.processed', {}))
                    : m(message('development.approval.queueHint', { count: items.length }))}
                </p>
                {items.map((item) => {
                  const current = selected?.approval!.id === item.approval!.id;
                  return (
                    <button
                      key={item.approval!.id}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setSelectedId(item.approval!.id);
                        setDetailOpen(true);
                        setFailure(null);
                      }}
                      aria-pressed={current}
                      className={cn(
                        'focus-ring flex items-center gap-[8px] rounded-sm px-[12px] py-[9px] text-left outline-none [overflow-wrap:anywhere]',
                        current ? 'md:bg-item-current' : 'hover:bg-hover',
                      )}
                    >
                      <span className="flex min-w-0 grow flex-col gap-[2px]">
                        <span className={cn('text-row text-text', current ? 'font-semibold' : 'font-medium')}>
                          {item.title}
                        </span>
                        <span className="text-meta text-text-muted md:text-text-secondary">
                          {processed
                            ? m(
                                message(
                                  item.approval!.status === 'approved'
                                    ? 'development.approval.approved'
                                    : 'development.approval.rejected',
                                  {},
                                ),
                              )
                            : m(
                                message('development.approval.queueMeta', {
                                  module: item.module,
                                  time: date(item.approval!.requestedAt),
                                }),
                              )}
                        </span>
                      </span>
                      <ChevronRight size={16} aria-hidden className="shrink-0 text-text-muted md:hidden" />
                    </button>
                  );
                })}
              </aside>
              {selected && (
                <article
                  className={cn(
                    'relative flex min-w-0 flex-1 flex-col gap-[20px] px-[16px] pb-[16px] pt-[16px] md:px-[24px] md:pb-[20px] md:pt-[22px] [overflow-wrap:anywhere]',
                    !detailOpen && 'max-md:hidden',
                  )}
                >
                  <BackLink onClick={() => setDetailOpen(false)} className="md:hidden">
                    {m(message(processed ? 'development.approval.processed' : 'development.approval.pending', {}))}
                  </BackLink>
                  <header className="flex items-start gap-[12px] md:pr-[188px]">
                    <div className="flex min-w-0 grow flex-col gap-[2px]">
                      <h2 className="text-h2 text-text">{selected.title}</h2>
                      <div className="flex flex-wrap items-center gap-[4px] text-meta text-text-muted">
                        <span className="font-mono text-text-secondary">{selected.id}</span>
                        <CopyIdButton id={selected.id} />
                        <span>
                          {m(message('development.approval.requested', { time: date(selected.approval!.requestedAt) }))}
                        </span>
                      </div>
                    </div>
                  </header>
                  {processed && (
                    <section className="flex flex-col gap-2 text-row text-text-secondary">
                      <h3>{m(message('development.approval.snapshot', {}))}</h3>
                      <p>
                        {m(
                          message('development.approval.decided', {
                            actor: selected.approval!.decidedBy!,
                            time: date(selected.approval!.decidedAt!),
                          }),
                        )}
                      </p>
                      {selected.approval!.reason && <p className="whitespace-pre-wrap">{selected.approval!.reason}</p>}
                    </section>
                  )}
                  {selected.design?.brief ? (
                    <section data-brief>
                      <SectionHead title={m(message('development.approval.brief', {}))} />
                      <MarkdownText>{selected.design.brief}</MarkdownText>
                    </section>
                  ) : null}
                  <section>
                    <SectionHead title={m(message('development.approval.purposeImpact', {}))} />
                    <MarkdownText className="max-w-[760px]">{`${selected.purpose}\n${selected.impact}`}</MarkdownText>
                  </section>
                  {selected.description && (
                    <section>
                      <SectionHead title={m(message('development.description', {}))} />
                      <MarkdownText className="max-w-[760px]">{selected.description}</MarkdownText>
                    </section>
                  )}
                  <section>
                    <SectionHead
                      title={m(message('development.approval.scope', {}))}
                      count={selected.design?.scope.length}
                    />
                    <div className="whitespace-pre-wrap font-mono text-[12px] leading-[18px] text-text-secondary">
                      {selected.design?.scope.join('\n')}
                    </div>
                  </section>
                  <section>
                    <SectionHead title={m(message('development.acceptance', {}))} count={selected.acceptance.length} />
                    <ol className="flex flex-col rounded-md p-[4px] shadow-[inset_0_0_0_1px_var(--border)]">
                      {selected.acceptance.map((entry, index) => (
                        <li
                          key={entry.id}
                          data-check={entry.check}
                          className="flex flex-wrap items-baseline gap-x-[12px] gap-y-[2px] px-[12px] py-[9px] md:flex-nowrap"
                        >
                          <span className="w-[16px] shrink-0 text-meta text-text-muted">{index + 1}</span>
                          <MarkdownText className="min-w-0 grow">{entry.text}</MarkdownText>
                          <span className="ml-[28px] shrink-0 text-meta text-text-muted md:ml-0 md:w-[64px] md:text-right">
                            {m(message(`development.condition.check.${entry.check}`, {}))}
                            {entry.via ? <span className="sr-only">{entry.via}</span> : null}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </section>
                  <details key={selected.approval?.id} open={!selected.design?.brief} data-plan className="group">
                    <summary className="flex cursor-pointer list-none items-center gap-[6px] text-row [&::-webkit-details-marker]:hidden">
                      <ChevronRight
                        size={14}
                        aria-hidden
                        className="shrink-0 text-text-secondary transition-transform group-open:rotate-90"
                      />
                      <span className="font-medium text-text-secondary">
                        {m(
                          message(
                            selected.design?.brief ? 'development.approval.showPlan' : 'development.approval.plan',
                            {},
                          ),
                        )}
                      </span>
                      <span className="text-meta text-text-muted">
                        {m(
                          message('development.approval.planLength', {
                            count: (selected.design?.planContent ?? selected.design?.plan ?? '').length,
                          }),
                        )}
                      </span>
                    </summary>
                    <div className="pt-[8px]">
                      <MarkdownText outline>{selected.design?.planContent ?? selected.design?.plan ?? ''}</MarkdownText>
                    </div>
                  </details>
                  <footer className="mt-auto flex flex-wrap items-center justify-between gap-[8px] border-t border-border pt-[12px]">
                    <TextLink intent="go" to={`/development/${encodeURIComponent(selected.id)}`}>
                      {m(message('development.approval.details', {}))}
                    </TextLink>
                    {!processed && (
                      <span className="text-meta text-text-muted">
                        {m(message('development.approval.outcomeHint', {}))}
                      </span>
                    )}
                  </footer>
                  {!processed && !canDecide && !session.loading && (
                    <p className="text-meta text-text-muted">{m(message('development.approval.login', {}))}</p>
                  )}
                  {!processed && (
                    <div
                      data-decision-bar
                      className="sticky bottom-0 -mx-[16px] -mb-[16px] mt-[8px] flex gap-[8px] border-t border-border bg-surface px-[16px] py-[12px] max-md:[&>*]:flex-1 md:absolute md:right-[24px] md:top-[22px] md:m-0 md:border-0 md:bg-transparent md:p-0"
                    >
                      {decisionButtons}
                    </div>
                  )}
                </article>
              )}
            </div>
          )}
        </PageBody>
      </main>
      <Dialog open={!!rejectTarget} onClose={() => setRejectTarget(null)} dismissible={!busy}>
        <DialogTitle>{m(message('development.approval.rejectTitle', {}))}</DialogTitle>
        <DialogDescription>{m(message('development.approval.rejectHint', {}))}</DialogDescription>
        <div className="flex flex-col gap-2">
          <label className="block text-[13px] text-text-muted" htmlFor="rejection-reason">
            {m(message('development.approval.reason', {}))}
          </label>
          <TextArea
            id="rejection-reason"
            maxLength={4000}
            value={reason}
            disabled={busy}
            onChange={(event) => setReason(event.target.value)}
            placeholder={m(message('development.approval.reasonPlaceholder', {}))}
          />
        </div>
        {failure && (
          <p role="alert" className="text-danger-text">
            {m(message(`development.approval.${failure}`, {}))}
          </p>
        )}
        <DialogActions>
          <button className={buttonClass({ variant: 'ghost' })} disabled={busy} onClick={() => setRejectTarget(null)}>
            {m(message('common.cancel', {}))}
          </button>
          <button
            className={buttonClass({ variant: 'danger' })}
            disabled={
              busy ||
              !!result.error ||
              !canDecide ||
              !items.some((item) => item.approval?.id === rejectTarget?.approval?.id)
            }
            onClick={() => rejectTarget && void decide(rejectTarget, 'rejected')}
          >
            {m(message('development.approval.confirmReject', {}))}
          </button>
        </DialogActions>
      </Dialog>
    </PageScaffold>
  );
}
