import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { Button } from '../components/ui/Button';
import { Radio, RadioGroup } from '../components/ui/Choice';
import { Dialog, DialogActions, DialogDescription, DialogTitle } from '../components/ui/Dialog';
import { EmptyState, ErrorState, Notice, Skeleton } from '../components/ui/Notice';
import { PageBody, PageHeader, PageScaffold, useIsNarrow } from '../components/ui/PageScaffold';
import { Pill } from '../components/ui/Pill';
import { StatusDot, type StatusTone } from '../components/ui/StatusDot';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../components/ui/TabCount';
import { useFetchJson } from '../hooks/useFetchJson';
import { apiFetch } from '../lib/apiFetch';
import { cn } from '../lib/cn';
import { formatClockTime, parseRuntimeTimestamp, relativeCalendarDayLabel } from '../lib/format';
import { useSessionContext } from '../lib/session-context';
import { useLocale, useMessage } from '../i18n';
import { message } from '../../../src/shared/i18n/messages';

interface PendingRequest {
  messagingGroupId: string;
  channelType: string;
  chatKind: 'dm' | 'group';
  chatName: string | null;
  senderName: string | null;
  firstMessage: string;
  createdAt: string;
}

interface RequestRecord {
  id: string;
  occurredAt: string;
  outcome: string;
  messagingGroupId: string;
  channelType: string;
  chatKind: 'dm' | 'group';
  senderName: string | null;
  agentGroupId: string | null;
  agentName: string | null;
  laterMessages: number | null;
}

interface RequestAgent {
  id: string;
  name: string;
  tools: 'none' | 'all' | number;
}

interface AccessRequestsView {
  pending: PendingRequest[];
  records: RequestRecord[];
  agents: RequestAgent[];
  cardsToday: number;
  cardLimit: number;
}

type Failure = 'failed' | 'login' | 'gone' | 'agentGone' | 'denied';

const RECORD_TONE: Record<string, StatusTone> = {
  'card-sent': 'info',
  'card-limit': 'warning',
  ignored: 'idle',
  connected: 'positive',
  'approve-refused': 'warning',
};

function channelName(channelType: string): string {
  return channelType.charAt(0).toUpperCase() + channelType.slice(1);
}

function useWhen() {
  const locale = useLocale();
  return (iso: string): string => {
    const date = parseRuntimeTimestamp(iso);
    if (!date) return iso;
    const now = new Date();
    return date.toDateString() === now.toDateString()
      ? formatClockTime(iso)
      : relativeCalendarDayLabel(iso, now, locale);
  };
}

function ToolsText({ tools }: { tools: RequestAgent['tools'] }) {
  const m = useMessage();
  if (tools === 'none') return <span>{m(message('accessRequests.toolsNone', {}))}</span>;
  if (tools === 'all') return <span className="text-warning">{m(message('accessRequests.toolsAll', {}))}</span>;
  return <span>{m(message('accessRequests.toolsCount', { n: tools }))}</span>;
}

function ConnectDialog({
  request,
  agents,
  busy,
  failure,
  onCancel,
  onConnect,
}: {
  request: PendingRequest;
  agents: RequestAgent[];
  busy: boolean;
  failure: Failure | null;
  onCancel: () => void;
  onConnect: (agentGroupId: string) => void;
}) {
  const m = useMessage();
  const when = useWhen();
  const [chosen, setAgentId] = useState(agents[0]?.id ?? '');
  const agentId = agents.some((agent) => agent.id === chosen) ? chosen : '';
  const name = request.chatName ?? request.senderName ?? m(message('accessRequests.unnamed', {}));
  const title =
    request.chatKind === 'group'
      ? m(message('accessRequests.dialogGroup', { name }))
      : m(message('accessRequests.dialogDm', { name }));
  return (
    <Dialog
      onClose={onCancel}
      dismissible={!busy}
      popupData={{ 'data-access-dialog': '' }}
      className="max-h-[calc(100dvh-32px)] max-md:max-h-[calc(100dvh-172px)]"
    >
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription className="text-meta text-text-muted">
        {m(
          message('accessRequests.dialogWhen', {
            channel: channelName(request.channelType),
            time: when(request.createdAt),
          }),
        )}
      </DialogDescription>
      <RadioGroup
        value={agentId}
        onValueChange={setAgentId}
        aria-label={m(message('accessRequests.agents', {}))}
        className="min-h-0 overflow-y-auto"
      >
        {agents.map((agent) => (
          <Radio
            key={agent.id}
            value={agent.id}
            className={cn('flex h-[40px] w-full shrink-0 rounded-sm px-[8px]', agent.id === agentId && 'bg-hover')}
          >
            <span className="flex min-w-0 flex-1 items-center justify-between gap-[12px]">
              <span className="truncate">{agent.name}</span>
              <span className="shrink-0 text-meta text-text-muted">
                <ToolsText tools={agent.tools} />
              </span>
            </span>
          </Radio>
        ))}
      </RadioGroup>
      {failure ? <Notice tone="error">{m(message(`accessRequests.${failure}`, {}))}</Notice> : null}
      <DialogActions>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          {m(message('common.cancel', {}))}
        </Button>
        <Button variant="primary" busy={busy} disabled={!agentId} onClick={() => onConnect(agentId)}>
          {m(message('accessRequests.connect', {}))}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function PendingRow({
  request,
  canDecide,
  busy,
  onIgnore,
  onConnect,
}: {
  request: PendingRequest;
  canDecide: boolean;
  busy: boolean;
  onIgnore: () => void;
  onConnect: () => void;
}) {
  const m = useMessage();
  const when = useWhen();
  const narrow = useIsNarrow();
  const group = request.chatKind === 'group';
  const channel = channelName(request.channelType);
  const name = request.chatName ?? request.senderName ?? m(message('accessRequests.unnamed', {}));
  const text =
    group && request.senderName
      ? m(message('accessRequests.groupMessage', { sender: request.senderName, text: request.firstMessage }))
      : request.firstMessage;
  const line = narrow ? m(message('accessRequests.channelMessage', { channel, text })) : text;
  return (
    <div
      role="listitem"
      data-request-row={request.messagingGroupId}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-[12px] gap-y-[4px] rounded-sm px-[12px] py-[10px] md:flex md:gap-y-0 [&:not(:first-child)]:shadow-[inset_0_1px_0_var(--bg-hover)]"
    >
      <div className="flex min-w-0 flex-col gap-[2px] max-md:contents md:flex-1">
        <div className="flex min-w-0 items-center gap-[8px]">
          <span className="truncate text-[14px] leading-[20px] text-text">{name}</span>
          <Pill>{m(message(group ? 'accessRequests.kindGroup' : 'accessRequests.kindDm', {}))}</Pill>
        </div>
        <div className="truncate text-[13px] leading-[18px] text-text-muted max-md:col-span-2 max-md:row-start-2 max-md:line-clamp-2 max-md:whitespace-normal">
          {line}
        </div>
      </div>
      <div className="hidden w-[120px] shrink-0 truncate text-[13px] leading-[18px] text-text-muted md:block">
        {channel}
      </div>
      <div className="w-[56px] shrink-0 text-right text-[13px] leading-[18px] text-text-muted max-md:col-start-2 max-md:row-start-1 max-md:w-auto">
        {when(request.createdAt)}
      </div>
      <div className="flex shrink-0 justify-end gap-[8px] max-md:col-span-2 md:w-[148px]">
        <Button size="sm" className="max-md:h-[32px]" disabled={!canDecide || busy} onClick={onIgnore}>
          {m(message('accessRequests.ignore', {}))}
        </Button>
        <Button
          size="sm"
          variant="primary"
          className="max-md:h-[32px]"
          disabled={!canDecide || busy}
          onClick={onConnect}
        >
          {m(message('accessRequests.connect', {}))}
        </Button>
      </div>
    </div>
  );
}

function outcomeText(record: RequestRecord, m: ReturnType<typeof useMessage>): string {
  switch (record.outcome) {
    case 'card-sent':
      return m(message('accessRequests.outcome.cardSent', {}));
    case 'card-limit':
      return m(message('accessRequests.outcome.cardLimit', {}));
    case 'ignored':
      return record.laterMessages
        ? m(message('accessRequests.outcome.ignoredLater', { n: record.laterMessages }))
        : m(message('accessRequests.outcome.ignored', {}));
    case 'connected':
      return m(message('accessRequests.outcome.connected', { agent: record.agentName ?? '' }));
    case 'approve-refused':
      return m(message('accessRequests.outcome.approveRefused', {}));
    default:
      return record.outcome;
  }
}

function RecordRow({ record }: { record: RequestRecord }) {
  const m = useMessage();
  const when = useWhen();
  const who = m(
    message('accessRequests.recordWho', {
      name: record.senderName ?? m(message('accessRequests.unnamed', {})),
      kind: m(message(record.chatKind === 'group' ? 'accessRequests.kindGroup' : 'accessRequests.kindDm', {})),
    }),
  );
  return (
    <div
      role="listitem"
      data-record-outcome={record.outcome}
      className="flex min-h-[44px] items-center gap-[12px] rounded-sm px-[12px] py-[6px] text-[13px] leading-[18px] [&:not(:first-child)]:shadow-[inset_0_1px_0_var(--bg-hover)]"
    >
      <StatusDot tone={RECORD_TONE[record.outcome] ?? 'idle'} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate text-text">{outcomeText(record, m)}</span>
      <span className="hidden w-[200px] shrink-0 truncate text-text-muted md:block">{who}</span>
      <span className="w-[80px] shrink-0 text-right text-text-muted">{when(record.occurredAt)}</span>
    </div>
  );
}

export default function AccessRequestsPage() {
  const m = useMessage();
  const session = useSessionContext();
  const [params, setParams] = useSearchParams();
  const records = params.get('tab') === 'records';
  const result = useFetchJson<AccessRequestsView>('/api/access-requests');
  const [connecting, setConnecting] = useState<PendingRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const canDecide = session.authenticated && session.provider === 'passkey';
  const view = result.data;

  async function post(path: string, body: object): Promise<Failure | null> {
    if (busy) return 'failed';
    setBusy(true);
    setFailure(null);
    try {
      const response = await apiFetch(`/api/access-requests/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (response.ok) {
        await result.refresh();
        return null;
      }
      const reason = ((await response.json().catch(() => ({}))) as { error?: unknown }).error;
      const kind: Failure =
        response.status === 404 || reason === 'not_pending'
          ? 'gone'
          : reason === 'agent_unavailable'
            ? 'agentGone'
            : reason === 'access_denied'
              ? 'denied'
              : response.status === 401 || response.status === 403
                ? 'login'
                : 'failed';
      setFailure(kind);
      if (kind === 'gone' || kind === 'agentGone') await result.refresh();
      return kind;
    } catch {
      setFailure('failed');
      return 'failed';
    } finally {
      setBusy(false);
    }
  }

  async function connect(agentGroupId: string) {
    if (!connecting) return;
    const failed = await post('connect', { messagingGroupId: connecting.messagingGroupId, agentGroupId });
    if (failed === null || failed === 'gone') setConnecting(null);
  }

  function chooseTab(next: 'pending' | 'records') {
    setParams(next === 'records' ? { tab: 'records' } : {});
    setFailure(null);
  }

  const tabs = [
    { id: 'pending' as const, label: m(message('accessRequests.tabPending', {})), count: view?.pending.length ?? null },
    { id: 'records' as const, label: m(message('accessRequests.tabRecords', {})), count: null },
  ];

  return (
    <PageScaffold data-page="access-requests" className="h-full">
      <main id="main-content" className="flex min-h-0 flex-1 flex-col">
        <PageHeader
          eyebrow={m(message('shell.nav.ops', {}))}
          title={m(message('accessRequests.title', {}))}
          actions={
            view ? (
              <span className="text-[13px] leading-[18px] text-text-muted">
                {m(message('accessRequests.cardsToday', { n: view.cardsToday, limit: view.cardLimit }))}
              </span>
            ) : null
          }
        >
          <nav className="flex gap-[20px]" aria-label={m(message('accessRequests.tabs', {}))}>
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={cn(TAB_WITH_COUNT, tabClass(records === (tab.id === 'records')))}
                aria-current={records === (tab.id === 'records') ? 'page' : undefined}
                onClick={() => chooseTab(tab.id)}
              >
                {tab.label}
                {tab.count === null ? null : <TabCount className="ml-[6px]">{tab.count}</TabCount>}
              </button>
            ))}
          </nav>
        </PageHeader>
        <PageBody className="flex flex-col gap-[16px]">
          {!canDecide && !session.loading && !records ? (
            <p className="text-meta text-text-muted">{m(message('accessRequests.login', {}))}</p>
          ) : null}
          {failure && !connecting ? <Notice tone="error">{m(message(`accessRequests.${failure}`, {}))}</Notice> : null}
          {result.error && !view ? (
            <ErrorState
              title={m(message('accessRequests.readFailed', { error: result.error.message }))}
              className="items-start px-0 text-left"
            />
          ) : null}
          {result.loading ? <Skeleton label={m(message('accessRequests.loading', {}))} /> : null}
          {view && !records ? (
            view.pending.length === 0 ? (
              <EmptyState title={m(message('accessRequests.emptyPending', {}))} />
            ) : (
              <div
                role="list"
                data-access-pending
                className="flex flex-col rounded-[12px] border border-border bg-surface p-[4px]"
              >
                {view.pending.map((request) => (
                  <PendingRow
                    key={request.messagingGroupId}
                    request={request}
                    canDecide={canDecide}
                    busy={busy}
                    onIgnore={() => void post('ignore', { messagingGroupId: request.messagingGroupId })}
                    onConnect={() => {
                      setFailure(null);
                      setConnecting(request);
                    }}
                  />
                ))}
              </div>
            )
          ) : null}
          {view && records ? (
            view.records.length === 0 ? (
              <EmptyState title={m(message('accessRequests.emptyRecords', {}))} />
            ) : (
              <div
                role="list"
                data-access-records
                className="flex flex-col rounded-[12px] border border-border bg-surface p-[4px]"
              >
                {view.records.map((record) => (
                  <RecordRow key={record.id} record={record} />
                ))}
              </div>
            )
          ) : null}
        </PageBody>
      </main>
      {connecting && view ? (
        <ConnectDialog
          key={connecting.messagingGroupId}
          request={connecting}
          agents={view.agents}
          busy={busy}
          failure={failure}
          onCancel={() => {
            setConnecting(null);
            setFailure(null);
          }}
          onConnect={(id) => void connect(id)}
        />
      ) : null}
    </PageScaffold>
  );
}
