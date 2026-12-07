import { ProblemInspection } from '../components/problems/ProblemInspection';
import type { IssueInspection } from '../../../src/shared/contracts/issue-inspection';
import { BackLink } from '../components/ui/BackLink';
import { useCallback, useMemo, useState } from 'react';
import { TextLink, textLinkClass } from '../components/ui/TextLink';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Check, ChevronDown, ChevronRight, Copy } from 'lucide-react';

import { Button } from '../components/ui/Button';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { ProblemHostLogs } from '../components/problems/ProblemHostLogs';
import { FilterSelect } from '../components/ui/FilterSelect';
import { PageBody, PageHeader, PageScaffold } from '../components/ui/PageScaffold';
import { StatusDot, type StatusTone } from '../components/ui/StatusDot';
import { Timeline, type TimelineEntry } from '../components/ui/Timeline';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/Notice';
import { apiFetch } from '../lib/apiFetch';
import { assertApiSuccess, readApiBody, requestFailure } from '../lib/apiError';
import type { ProductFailure } from '../../../src/shared/i18n/product-errors';
import { cn } from '../lib/cn';
import { useRuntimeFormat } from '../hooks/useRuntimeFormat';
import { formatShortDateTime, parseRuntimeTimestamp } from '../lib/format';
import { groupPath, problemsPath, sessionPath } from '../lib/links';
import { shortId, useEntityNames } from '../hooks/useEntityNames';
import { useIssue } from '../hooks/useIssues';
import { useLegacyMessage, useLocale, useMessage } from '../i18n';
import type { IssueGroupView } from '../types-events';
import { message, type MessageRef } from '../../../src/shared/i18n/messages';
import { Notice } from '../components/ui/Notice';

const SILENCE_DAYS = [1, 3, 7, 14] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

interface RuntimeAction {
  id: 'stop-container' | 'rebuild-group' | 'retry-delivery' | 'cancel-delivery' | 'cancel-current-task';
  labelMessage: MessageRef;
  endpoint: string;
  body: Record<string, unknown>;
  tone: 'danger' | 'default';
}

interface PendingAction {
  action: RuntimeAction;
  opId: string;
  summary: string;
  summaryMessage?: MessageRef;
}

interface ActionReceipt {
  summary?: string;
  summaryMessage?: MessageRef;
  actionLabel?: MessageRef;
  silenceDays?: number;
}

function newOpId(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `op-${Date.now()}`;
}

function stateLabel(issue: IssueGroupView, m: ReturnType<typeof useMessage>): string {
  if (issue.state === 'firing') return m({ key: 'state.ongoing', params: {} });
  if (issue.state === 'silenced') return m({ key: 'state.silenced', params: {} });
  if (issue.state === 'resolved') return m({ key: 'state.resolved', params: {} });
  return m({ key: 'state.stopped', params: {} });
}

function severityLabel(issue: IssueGroupView, m: ReturnType<typeof useMessage>): string {
  return issue.peakSeverity === 'critical' || issue.peakSeverity === 'error'
    ? m({ key: 'severity.error', params: {} })
    : m({ key: 'severity.warning', params: {} });
}

function availableActions(issue: IssueGroupView): RuntimeAction[] {
  const latest = issue.occurrences[0];
  if (!latest) return [];
  const sessionId = latest.sessionId;
  const agentGroupId = issue.activeAgentGroupIds[0] ?? issue.affectedAgentGroupIds[0];
  const messageId = typeof latest.detail.messageId === 'string' ? latest.detail.messageId : null;
  const actions: RuntimeAction[] = [];
  if (
    latest.kind === 'session.chat-blocked-by-task' &&
    sessionId &&
    typeof latest.detail.blockingTaskId === 'string' &&
    latest.detail.blockingTaskActive !== false &&
    (issue.state === 'firing' || issue.state === 'silenced')
  ) {
    actions.push({
      id: 'cancel-current-task',
      labelMessage: { key: 'action.cancelCurrentTask', params: {} },
      endpoint: `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(latest.detail.blockingTaskId)}/cancel-current`,
      body: {},
      tone: 'danger',
    });
  }

  if (latest.kind.startsWith('container.') && sessionId) {
    actions.push({
      id: 'stop-container',
      labelMessage: { key: 'action.stopContainer', params: {} },
      endpoint: `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}/stop-container`,
      body: { reason: `operator action for problem ${issue.issueKey}` },
      tone: 'danger',
    });
  }
  if (latest.kind.startsWith('container.') && agentGroupId) {
    actions.push({
      id: 'rebuild-group',
      labelMessage: { key: 'action.rebuildContainers', params: {} },
      endpoint: `/api/runtime-board/groups/${encodeURIComponent(agentGroupId)}/rebuild`,
      body: { reason: `operator action for problem ${issue.issueKey}` },
      tone: 'default',
    });
  }
  if (latest.kind === 'delivery.retry-scheduled' && sessionId && messageId) {
    actions.push({
      id: 'retry-delivery',
      labelMessage: { key: 'action.retryNow', params: {} },
      endpoint: `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}/delivery/${encodeURIComponent(messageId)}/retry-now`,
      body: {},
      tone: 'default',
    });
    actions.push({
      id: 'cancel-delivery',
      labelMessage: { key: 'action.cancelDelivery', params: {} },
      endpoint: `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}/delivery/${encodeURIComponent(messageId)}/cancel`,
      body: { reason: `operator cancelled delivery for problem ${issue.issueKey}` },
      tone: 'danger',
    });
  }
  return actions;
}

async function postIssueAck(issueKey: string, days: number): Promise<ActionReceipt> {
  const response = await apiFetch(`/api/runtime-board/issues/${encodeURIComponent(issueKey)}/ack`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      opId: newOpId(),
      until: new Date(Date.now() + days * DAY_MS).toISOString(),
      reason: `operator silence for ${days} days`,
    }),
  });
  const parsed = await readApiBody(response);
  assertApiSuccess(response, parsed);
  const body = parsed as ActionReceipt;
  return { summary: body.summary, summaryMessage: body.summaryMessage, silenceDays: days };
}

export function ProblemActionError({ failure }: { failure: ProductFailure }) {
  const m = useMessage();
  return (
    <Notice tone="error" className="mt-3">
      {m(failure.message)}
    </Notice>
  );
}

function ProblemActionBar({
  issue,
  onChanged,
  onReceipt,
}: {
  issue: IssueGroupView;
  onChanged: () => void;
  onReceipt: (receipt: ActionReceipt) => void;
}) {
  const m = useMessage();
  const legacy = useLegacyMessage();
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ProductFailure | null>(null);
  const actions = useMemo(() => availableActions(issue), [issue]);

  const request = useCallback(
    async (action: RuntimeAction, confirm = false, opId = newOpId()) => {
      setBusy(action.id);
      setError(null);
      try {
        const response = await apiFetch(action.endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...action.body, opId, ...(confirm ? { confirm: true } : {}) }),
        });
        const parsed = await readApiBody(response);
        assertApiSuccess(response, parsed);
        const body = parsed as {
          ok?: boolean;
          error?: string;
          summary?: string;
          requiresConfirm?: boolean;
          summaryMessage?: MessageRef;
        };
        if (response.ok && body.requiresConfirm && typeof body.summary === 'string' && !confirm) {
          setPending({ action, opId, summary: body.summary, summaryMessage: body.summaryMessage });
          return;
        }
        onReceipt({ summary: body.summary, summaryMessage: body.summaryMessage, actionLabel: action.labelMessage });
        onChanged();
      } catch (err) {
        setError(requestFailure(err));
      } finally {
        setBusy(null);
      }
    },
    [onChanged, onReceipt],
  );

  const silence = useCallback(
    async (days: number) => {
      setBusy(`silence-${days}`);
      setError(null);
      try {
        onReceipt(await postIssueAck(issue.issueKey, days));
        onChanged();
      } catch (err) {
        setError(requestFailure(err));
      } finally {
        setBusy(null);
      }
    },
    [issue.issueKey, onChanged, onReceipt],
  );

  return (
    <>
      <div
        className="flex flex-wrap items-center gap-[8px] max-md:grid max-md:w-full max-md:grid-cols-[repeat(auto-fit,minmax(0,1fr))]"
        aria-label={m({ key: 'detail.actions', params: {} })}
      >
        {actions.map((action) => (
          <Button
            key={action.id}
            onClick={() => void request(action)}
            className="max-md:w-full"
            disabled={busy !== null && busy !== action.id}
            busy={busy === action.id}
          >
            {busy === action.id ? m({ key: 'action.running', params: {} }) : m(action.labelMessage)}
          </Button>
        ))}
        {issue.state === 'firing' ? (
          <FilterSelect
            className="max-md:w-full"
            label={m({ key: 'action.silence', params: {} })}
            value=""
            disabled={busy !== null}
            options={[
              { value: '', label: m({ key: 'detail.selectDuration', params: {} }) },
              ...SILENCE_DAYS.map((days) => ({
                value: String(days),
                label: m({ key: 'action.silenceDays', params: { d: days } }),
              })),
            ]}
            onChange={(value) => {
              const days = Number(value);
              if (days > 0) void silence(days);
            }}
          />
        ) : null}
      </div>
      {error ? <ProblemActionError failure={error} /> : null}
      {pending ? (
        <ConfirmDialog
          title={m({ key: 'action.confirm', params: { action: m(pending.action.labelMessage) } })}
          ariaLabel={m({ key: 'action.confirm', params: { action: m(pending.action.labelMessage) } })}
          description={
            <span data-confirm-summary>
              {pending.summaryMessage ? legacy(pending.summaryMessage, pending.summary) : pending.summary}
            </span>
          }
          confirmLabel={m({ key: 'action.confirm', params: { action: m(pending.action.labelMessage) } })}
          tone={pending.action.tone === 'danger' ? 'danger' : 'accent'}
          busy={busy === pending.action.id}
          onConfirm={() => void request(pending.action, true, pending.opId).finally(() => setPending(null))}
          onCancel={() => setPending(null)}
        />
      ) : null}
    </>
  );
}

function Field({
  label,
  children,
  wide = false,
  full = false,
  size = 'sm',
}: {
  label: string;
  full?: boolean;
  children: React.ReactNode;
  wide?: boolean;
  size?: 'xs' | 'sm';
}) {
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col gap-[2px]',
        wide && 'min-w-[min(320px,100%)]',
        full && 'col-span-3 md:col-auto',
      )}
    >
      <dt className={cn('text-text-muted', size === 'xs' ? 'text-[11px] leading-[14px]' : 'text-meta')}>{label}</dt>
      <dd className="text-row text-text [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function CopyableId({ children }: { children: string }) {
  const m = useMessage();
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(children);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }
  const Icon = copied ? Check : Copy;
  return (
    <span className="flex min-w-0 items-center gap-[6px]">
      <IdText>{children}</IdText>
      <button
        type="button"
        onClick={() => void copy()}
        aria-label={m(message(copied ? 'detail.copied' : 'detail.copy', {}))}
        className="shrink-0 rounded-xs p-[2px] text-text-muted outline-none hover:text-text focus-visible:outline-2 focus-visible:outline-accent"
      >
        <Icon size={12} aria-hidden />
      </button>
    </span>
  );
}

function IdText({ children }: { children: React.ReactNode }) {
  return <span className="font-mono text-[12px] leading-[16px]">{children}</span>;
}

function Card({ children, className, ...props }: React.ComponentPropsWithoutRef<'section'>) {
  return (
    <section className={cn('flex min-w-0 flex-col rounded-md border border-border bg-surface', className)} {...props}>
      {children}
    </section>
  );
}

function CardHeading({ children }: { children: React.ReactNode }) {
  return <h2 className="text-[15px] font-semibold leading-[20px] text-text">{children}</h2>;
}

interface HistoryRow {
  event: IssueGroupView['occurrences'][number];
  showSession: boolean;
  deliveryTarget: string | null;
  showDeliveryTarget: boolean;
  label: string;
  collapsedCount: number;
}

function occurrenceDetail(
  event: IssueGroupView['occurrences'][number],
  m: ReturnType<typeof useMessage>,
  format: ReturnType<typeof useRuntimeFormat>,
): string | null {
  if (event.kind !== 'delivery.retry-scheduled') return null;
  const attempts = typeof event.detail.attempts === 'number' ? event.detail.attempts : null;
  const nextAttemptAt = typeof event.detail.nextAttemptAt === 'string' ? event.detail.nextAttemptAt : null;
  return attempts === null
    ? null
    : m({ key: 'history.retryN', params: { n: attempts, t: nextAttemptAt ? format.when(nextAttemptAt) : '—' } });
}

function deliveryTargetLabel(
  event: IssueGroupView['occurrences'][number],
  m: ReturnType<typeof useMessage>,
): string | null {
  if (!event.kind.startsWith('delivery.')) return null;
  const messageId = typeof event.detail.messageId === 'string' ? event.detail.messageId : null;
  if (!messageId) return null;
  const channelType =
    typeof event.detail.channelType === 'string'
      ? event.detail.channelType
      : m({ key: 'detail.waitingUnrecorded', params: {} });
  const channel =
    channelType === 'wechat'
      ? m({ key: 'channel.wechat', params: {} })
      : channelType === 'telegram'
        ? 'Telegram'
        : channelType === 'whatsapp'
          ? 'WhatsApp'
          : channelType;
  const shortId = messageId.split('-').at(-1) ?? messageId;
  return m({ key: 'detail.deliveryTarget', params: { channel, id: shortId } });
}

function historyRows(
  occurrences: IssueGroupView['occurrences'],
  m: ReturnType<typeof useMessage>,
  format: ReturnType<typeof useRuntimeFormat>,
): HistoryRow[] {
  const blocks: Array<{ events: IssueGroupView['occurrences']; detail: string | null }> = [];
  for (const event of occurrences) {
    const detail = occurrenceDetail(event, m, format);
    const preceding = blocks.at(-1);
    const sameAsPreceding =
      preceding &&
      preceding.events[0].sessionId === event.sessionId &&
      preceding.events[0].summary === event.summary &&
      preceding.detail === detail;
    if (sameAsPreceding) preceding.events.push(event);
    else blocks.push({ events: [event], detail });
  }

  let previousSessionId: string | null | undefined;
  let previousDeliveryTarget: string | null = null;
  return blocks.map(({ events, detail }) => {
    const event = events[0];
    const collapsedCount = detail === null ? events.length : 1;
    const oldest = events.at(-1)!;
    const label =
      collapsedCount > 1
        ? m({
            key: 'detail.historyCollapsed',
            params: {
              n: collapsedCount,
              from: format.shortDate(oldest.occurredAt),
              to: format.shortDate(event.occurredAt),
            },
          })
        : (detail ?? event.summary);
    const showSession = event.sessionId !== previousSessionId;
    previousSessionId = event.sessionId;
    const deliveryTarget = deliveryTargetLabel(event, m);
    const showDeliveryTarget = deliveryTarget !== null && deliveryTarget !== previousDeliveryTarget;
    previousDeliveryTarget = deliveryTarget;
    return { event, showSession, deliveryTarget, showDeliveryTarget, label, collapsedCount };
  });
}

function stateTone(issue: IssueGroupView): StatusTone {
  if (issue.state === 'firing')
    return issue.peakSeverity === 'error' || issue.peakSeverity === 'critical' ? 'danger' : 'warning';
  if (issue.state === 'silenced') return 'warning';
  if (issue.state === 'resolved') return 'positive';
  return 'idle';
}

function TechnicalDetails({
  issue,
  names,
  inspection,
}: {
  issue: IssueGroupView;
  names: ReturnType<typeof useEntityNames>;
  inspection: IssueInspection | null;
}) {
  const m = useMessage();
  const format = useRuntimeFormat();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [allGroups, setAllGroups] = useState(false);
  const latest = issue.occurrences[0] ?? null;
  const chain = issue.evidence.causeChain;
  const perGroup = issue.occurrenceCountsByAgentGroup;
  const shownGroups = allGroups ? perGroup : perGroup.slice(0, 4);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <Card data-problem-technical className="gap-[16px] px-[24px] py-[12px]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex h-[20px] items-center gap-[10px] text-left text-row text-text-secondary outline-none focus-visible:outline-2 focus-visible:outline-accent"
      >
        <Icon size={12} aria-hidden className="shrink-0 text-text-muted" />
        {m(message('inspection.details', {}))}
      </button>
      {open ? (
        <div className="flex flex-col gap-[16px] pb-[8px]">
          <dl className="grid grid-cols-3 gap-x-[16px] gap-y-[14px] md:flex md:flex-wrap md:gap-x-[40px]">
            {issue.owner ? <Field label={m(message('detail.techModule', {}))}>{issue.owner}</Field> : null}
            {latest ? (
              <Field label={m(message('detail.techAction', {}))}>
                <IdText>{latest.kind}</IdText>
              </Field>
            ) : null}
            <Field label={m(message('detail.techFirst', {}))}>{formatShortDateTime(issue.firstSeenAt, locale)}</Field>
            <Field label={m(message('detail.techLast', {}))}>{formatShortDateTime(issue.lastSeenAt, locale)}</Field>
            {latest ? (
              <Field label={m(message('detail.techEventId', {}))}>
                <CopyableId>{latest.id}</CopyableId>
              </Field>
            ) : null}
            {latest?.taskId ? (
              <Field label={m(message('detail.techTaskId', {}))}>
                <CopyableId>{latest.taskId}</CopyableId>
              </Field>
            ) : null}
            {latest?.sessionId ? (
              <Field label={m(message('detail.techSessionId', {}))}>
                <CopyableId>{latest.sessionId}</CopyableId>
              </Field>
            ) : null}
            {perGroup.length > 0 ? (
              <Field full label={m(message('detail.techPerGroup', {}))}>
                {shownGroups
                  .map(
                    (entry) =>
                      `${names.agentGroupName(entry.agentGroupId) ?? entry.agentGroupId} ${format.number(entry.occurrenceCount)}`,
                  )
                  .join(m(message('usage.listJoin', {})))}
                {!allGroups && perGroup.length > shownGroups.length ? (
                  <>
                    {' '}
                    <TextLink intent="action" onClick={() => setAllGroups(true)}>
                      {m(message('detail.showRestGroups', { n: perGroup.length - shownGroups.length }))}
                    </TextLink>
                  </>
                ) : null}
              </Field>
            ) : null}
            {inspection ? (
              <>
                <Field label={m(message('inspection.location', {}))}>{inspection.location.summary}</Field>
                <Field label={m(message('inspection.cause', {}))}>
                  {m(message(`inspection.${inspection.cause.status}`, {}))}
                </Field>
                <Field label={m(message('inspection.impact', {}))}>{inspection.impact}</Field>
                {inspection.pattern ? (
                  <Field label={m(message('inspection.pattern', {}))}>{inspection.pattern}</Field>
                ) : null}
                <Field full label={m(message('inspection.relatedWork', {}))}>
                  {inspection.relatedWork.length
                    ? inspection.relatedWork.map((work, index) => (
                        <span key={index}>
                          {index > 0 ? m(message('usage.listJoin', {})) : null}
                          {/^DEV-[a-z0-9]+$/i.test(work) ? (
                            <Link className={textLinkClass('inline')} to={`/development/${encodeURIComponent(work)}`}>
                              {work}
                            </Link>
                          ) : (
                            work
                          )}
                        </span>
                      ))
                    : m(message('inspection.none', {}))}
                </Field>
              </>
            ) : null}
          </dl>
          {chain.length > 0 ? (
            <div className="flex flex-col gap-[6px]">
              <div className="text-meta text-text-muted">{m(message('detail.techCauseChain', {}))}</div>
              <ol className="flex flex-col gap-[4px]">
                {chain.map((line, index) => (
                  <li key={`${line}-${index}`} className="flex items-center gap-[10px] text-row text-text">
                    <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full bg-tag text-[11px] tabular-nums text-text-secondary">
                      {index + 1}
                    </span>
                    {line}
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
          {issue.evidence.raw ? (
            <div className="flex flex-col gap-[6px]">
              <div className="text-meta text-text-muted">{m(message('detail.techRawError', {}))}</div>
              <pre className="overflow-x-auto rounded-sm bg-tag px-[14px] py-[10px] font-mono text-[12px] leading-[16px] text-text">
                {issue.evidence.raw}
              </pre>
            </div>
          ) : null}
          {inspection && (inspection.evidence.length > 0 || inspection.details) ? (
            <div className="flex flex-col gap-[6px]">
              <div className="text-meta text-text-muted">{m(message('inspection.evidence', {}))}</div>
              <pre className="overflow-x-auto whitespace-pre-wrap rounded-sm bg-tag px-[14px] py-[10px] font-mono text-[12px] leading-[16px] text-text [overflow-wrap:anywhere]">
                {[...inspection.evidence, ...(inspection.details ? ['', inspection.details] : [])].join('\n')}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

const HISTORY_PREVIEW = 5;
const GROUPS_PREVIEW = 5;

export default function ProblemDetailPage() {
  const format = useRuntimeFormat();
  const locale = useLocale();
  const m = useMessage();
  const legacy = useLegacyMessage();
  const { issueKey = '' } = useParams<{ issueKey: string }>();
  const [params] = useSearchParams();
  const names = useEntityNames();
  const detail = useIssue(issueKey || null);
  const [actionReceipt, setActionReceipt] = useState<ActionReceipt | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [countsOpen, setCountsOpen] = useState(
    () => typeof window.matchMedia !== 'function' || window.matchMedia('(min-width: 768px)').matches,
  );
  const issue = detail.data;
  const scopedGroupId = params.get('filter.agentGroup')?.trim() || null;
  const back = problemsPath({
    filterTaskId: params.get('filter.task') ?? undefined,
    filterSessionId: params.get('filter.session') ?? undefined,
    filterAgentGroupId: scopedGroupId ?? undefined,
  });

  if (detail.loading && !issue)
    return (
      <PageScaffold data-lens="problem-detail" className="p-8">
        <Skeleton label={m({ key: 'detail.loading', params: {} })} />
      </PageScaffold>
    );
  if (!issue)
    return (
      <PageScaffold data-lens="problem-detail" className="p-8">
        <ErrorState title={m({ key: 'detail.notFound', params: {} })} />
      </PageScaffold>
    );

  const scopedCount = scopedGroupId
    ? issue.occurrenceCountsByAgentGroup.find((entry) => entry.agentGroupId === scopedGroupId)?.occurrenceCount
    : undefined;
  const currentGroups = issue.activeAgentGroupIds.length > 0 ? issue.activeAgentGroupIds : issue.affectedAgentGroupIds;
  const latest = issue.occurrences[0] ?? null;
  const history = historyRows(
    issue.occurrences.filter((event) => event.detail.phase !== 'observation'),
    m,
    format,
  );
  const shownHistory = historyOpen ? history : history.slice(0, HISTORY_PREVIEW);
  const block = issue.occurrences.find((event) => event.kind === 'session.chat-blocked-by-task');
  const cleared = issue.occurrences.find((event) => event.kind === 'session.chat-block-cleared');
  const waiting = (cleared?.detail.waitingMessages ?? block?.detail.waitingMessages) as
    Array<{ id: string; timestamp: string; channelType: string | null; repliedAt?: string | null }> | undefined;
  const join = m(message('usage.listJoin', {}));
  const perGroup = [...issue.occurrenceCountsByAgentGroup].sort((a, b) => b.occurrenceCount - a.occurrenceCount);
  const shownGroups = groupsOpen ? perGroup : perGroup.slice(0, GROUPS_PREVIEW);
  const globalText =
    issue.occurrenceCountsByAgentGroup.length > 1
      ? m({
          key: 'facts.globalMulti',
          params: { n: issue.occurrenceCount, m: issue.occurrenceCountsByAgentGroup.length },
        })
      : m({ key: 'detail.count', params: { n: issue.occurrenceCount } });

  const severity =
    issue.peakSeverity === 'error' || issue.peakSeverity === 'critical' ? 'severity.error' : 'severity.warning';
  const stateWords =
    issue.state === 'firing'
      ? [m({ key: severity, params: {} }), stateLabel(issue, m)].join(join)
      : stateLabel(issue, m);

  const stateEntries: TimelineEntry[] = [
    {
      id: 'state',
      tone: stateTone(issue),
      event: stateLabel(issue, m),
      time: formatShortDateTime(issue.lastSeenAt, locale),
    },
    ...(issue.state === 'silenced' && issue.silencedUntil
      ? [
          {
            id: 'silence',
            tone: 'warning' as const,
            event: m({ key: 'detail.silenceExpires', params: {} }),
            time: formatShortDateTime(issue.silencedUntil, locale),
          },
        ]
      : []),
    {
      id: 'first',
      tone: 'idle',
      event: m({ key: 'detail.firstRecorded', params: {} }),
      time: formatShortDateTime(issue.firstSeenAt, locale),
    },
  ];

  return (
    <PageScaffold data-lens="problem-detail" className="h-full">
      <main id="main-content" className="flex min-h-0 flex-1 flex-col">
        <div className="px-[16px] pt-[16px] md:px-[32px] md:pt-[20px]">
          <BackLink to={back}>{m({ key: 'detail.back', params: {} })}</BackLink>
        </div>
        <PageHeader
          stackActions
          className="pt-[12px] md:pt-[12px]"
          eyebrow={m(message('shell.nav.ops', {}))}
          title={legacy(issue.titleMessage, issue.title)}
          note={
            <span className="flex flex-wrap items-center gap-x-[16px] gap-y-[4px]" data-problem-status>
              <StatusDot tone={stateTone(issue)} className="text-row">
                {stateWords}
              </StatusDot>
              <span>{globalText}</span>
              <span>
                {m({ key: 'facts.last', params: {} })} {format.when(issue.lastSeenAt)}
              </span>
            </span>
          }
          actions={<ProblemActionBar issue={issue} onChanged={detail.refresh} onReceipt={setActionReceipt} />}
        />
        <PageBody className="flex flex-col gap-[24px]">
          {actionReceipt ? (
            <Notice tone="success">
              {legacy(
                actionReceipt.summaryMessage,
                actionReceipt.summary ??
                  (actionReceipt.silenceDays !== undefined
                    ? m({ key: 'action.silencedReceipt', params: { d: actionReceipt.silenceDays } })
                    : actionReceipt.actionLabel
                      ? m({ key: 'action.receipt', params: { action: m(actionReceipt.actionLabel) } })
                      : ''),
              )}
            </Notice>
          ) : null}

          <ProblemInspection
            key={issue.issueKey}
            issueKey={issue.issueKey}
            automatic={issue.peakSeverity === 'error' || issue.peakSeverity === 'critical'}
            technical={(latestInspection) => (
              <TechnicalDetails issue={issue} names={names} inspection={latestInspection} />
            )}
          />

          <Card className="px-[20px] py-[14px]">
            <dl className="flex flex-wrap gap-x-[40px] gap-y-[12px]">
              <Field size="xs" label={m({ key: 'facts.first', params: {} })}>
                {formatShortDateTime(issue.firstSeenAt, locale)}
              </Field>
              <Field size="xs" label={m({ key: 'facts.last', params: {} })}>
                {formatShortDateTime(issue.lastSeenAt, locale)}
              </Field>
              <Field size="xs" label={m({ key: 'facts.global', params: {} })}>
                {globalText}
              </Field>
              {scopedGroupId && scopedCount !== undefined ? (
                <Field
                  size="xs"
                  label={m({
                    key: 'detail.groupLocal',
                    params: { group: names.agentGroupName(scopedGroupId) ?? scopedGroupId },
                  })}
                >
                  {m({ key: 'detail.count', params: { n: scopedCount } })}
                </Field>
              ) : null}
              <Field size="xs" label={m({ key: 'facts.currentAffected', params: {} })}>
                {currentGroups.map((id, index) => (
                  <span key={id}>
                    {index > 0 ? m(message('usage.listJoin', {})) : null}
                    <Link to={groupPath(id)} className={textLinkClass('inline')}>
                      {names.agentGroupName(id) ?? id}
                    </Link>
                  </span>
                ))}
              </Field>
              <Field size="xs" wide label={m({ key: 'facts.next', params: {} })}>
                {legacy(issue.nextStepMessage, issue.nextStep ?? m({ key: 'detail.viewRawEvidence', params: {} }))}
              </Field>
            </dl>
          </Card>

          {block && waiting ? (
            <section className="flex flex-col gap-[10px]" data-problem-waiting>
              <CardHeading>{m({ key: 'detail.waitingMessages', params: {} })}</CardHeading>
              <p className="text-meta text-text-muted">{m({ key: 'detail.waitingThreshold', params: {} })}</p>
              <div role="table" className="flex flex-col rounded-md border border-border bg-surface p-[4px]">
                <div role="row" className="flex items-center gap-[16px] px-[12px] py-[8px] text-meta text-text-muted">
                  {(
                    [
                      'detail.waitingArrival',
                      'detail.waitingSource',
                      'detail.waitingElapsed',
                      'detail.waitingRepliedAt',
                    ] as const
                  ).map((key) => (
                    <div role="columnheader" key={key} className="min-w-0 flex-1">
                      {m({ key, params: {} })}
                    </div>
                  ))}
                </div>
                {waiting.map((waitingMessage) => {
                  const seconds = Math.max(
                    0,
                    Math.floor(
                      ((waitingMessage.repliedAt
                        ? (parseRuntimeTimestamp(waitingMessage.repliedAt)?.getTime() ?? Number.NaN)
                        : cleared
                          ? (parseRuntimeTimestamp(cleared.occurredAt)?.getTime() ?? Number.NaN)
                          : Date.now()) -
                        (parseRuntimeTimestamp(waitingMessage.timestamp)?.getTime() ?? Number.NaN)) /
                        1000,
                    ),
                  );
                  return (
                    <div
                      role="row"
                      key={waitingMessage.id}
                      className="flex items-center gap-[16px] rounded-sm px-[12px] py-[10px] text-row text-text"
                    >
                      <div role="cell" className="min-w-0 flex-1">
                        {format.absolute(waitingMessage.timestamp)}
                      </div>
                      <div role="cell" className="min-w-0 flex-1">
                        {waitingMessage.channelType === 'telegram'
                          ? 'Telegram'
                          : waitingMessage.channelType === 'wechat'
                            ? m({ key: 'channel.wechat', params: {} })
                            : (waitingMessage.channelType ?? m({ key: 'detail.waitingUnrecorded', params: {} }))}
                      </div>
                      <div role="cell" className="min-w-0 flex-1">
                        {m({ key: 'detail.waitingDuration', params: { seconds } })}
                      </div>
                      <div role="cell" className="min-w-0 flex-1">
                        {waitingMessage.repliedAt
                          ? format.absolute(waitingMessage.repliedAt)
                          : m({ key: 'detail.waitingUnrecorded', params: {} })}
                      </div>
                    </div>
                  );
                })}
              </div>
              <p className="text-meta text-text-muted">{m({ key: 'detail.waitingNote', params: {} })}</p>
            </section>
          ) : null}

          <section className="flex flex-col gap-[10px]" data-problem-latest>
            <CardHeading>{m({ key: 'detail.lastOccurrence', params: {} })}</CardHeading>
            <Card className="gap-[16px] px-[20px] py-[16px]">
              <div className="flex flex-wrap items-center gap-x-[24px] gap-y-[8px] text-row">
                <span className="flex gap-[6px] text-text-secondary">
                  {m({ key: 'detail.time', params: {} })}
                  <span className="text-text-muted">
                    {latest ? formatShortDateTime(latest.occurredAt, locale, true) : '—'}
                  </span>
                </span>
                {latest?.sessionId ? (
                  <Link
                    to={sessionPath(latest.sessionId, { tab: 'activity', issueKey: issue.issueKey })}
                    className={textLinkClass('inline')}
                  >
                    {m({ key: 'detail.session', params: { session: latest.sessionId } })}
                  </Link>
                ) : null}
              </div>
              {issue.evidence.execution ? (
                <div className="flex flex-col gap-[4px]">
                  <h3 className="text-meta font-medium text-text-secondary">
                    {m({ key: 'evidence.doing', params: {} })}
                  </h3>
                  <p
                    className="text-[14px] leading-[20px] text-text"
                    title={issue.evidence.executionTooltip ?? undefined}
                  >
                    {legacy(issue.evidence.executionMessage, issue.evidence.execution)}
                  </p>
                </div>
              ) : null}
              {issue.evidence.causeChain.length > 0 || issue.evidence.raw ? (
                <div className="flex flex-col gap-[6px]">
                  <h3 className="text-meta font-medium text-text-secondary">
                    {m({ key: 'evidence.raw', params: {} })}
                  </h3>
                  {issue.evidence.causeChain.length > 0 ? (
                    <pre className="overflow-x-auto rounded-sm bg-tag px-[14px] py-[12px] font-mono text-[12px] leading-[16px] text-text-secondary">
                      {issue.evidence.causeChain.map((line, index) => (
                        <span
                          key={`${line}-${index}`}
                          className={
                            index === issue.evidence.causeChain.length - 1 ? 'block text-danger-text' : 'block'
                          }
                        >
                          {line}
                        </span>
                      ))}
                    </pre>
                  ) : (
                    <pre className="overflow-x-auto rounded-sm bg-tag px-[14px] py-[12px] font-mono text-[12px] leading-[16px] text-text-secondary">
                      {issue.evidence.raw}
                    </pre>
                  )}
                </div>
              ) : null}
              <ProblemHostLogs sessionId={latest?.sessionId ?? null} occurredAt={latest?.occurredAt ?? null} />
            </Card>
          </section>

          <div className="grid items-start gap-[16px] xl:grid-cols-[minmax(0,1fr)_380px]">
            <section className="flex min-w-0 flex-col gap-[10px]" data-problem-history>
              <CardHeading>{m({ key: 'detail.history', params: {} })}</CardHeading>
              <div role="table" className="flex flex-col rounded-md border border-border bg-surface p-[4px]">
                <div
                  role="row"
                  className="hidden items-center gap-[16px] px-[12px] py-[8px] text-meta text-text-muted md:flex"
                >
                  <div role="columnheader" className="w-[96px] shrink-0">
                    {m({ key: 'detail.time', params: {} })}
                  </div>
                  <div role="columnheader" className="w-[120px] shrink-0">
                    {m({ key: 'detail.sessionColumn', params: {} })}
                  </div>
                  <div role="columnheader" className="min-w-0 flex-1">
                    {m({ key: 'detail.recordColumn', params: {} })}
                  </div>
                </div>
                {shownHistory.map((row) => (
                  <div
                    role="row"
                    key={row.event.id}
                    className="flex flex-wrap items-center gap-x-[16px] gap-y-[2px] rounded-sm px-[12px] py-[9px] text-row hover:bg-hover"
                  >
                    <div role="cell" className="w-[96px] shrink-0 text-text-muted">
                      {formatShortDateTime(row.event.occurredAt, locale)}
                    </div>
                    <div role="cell" className="w-[120px] shrink-0 text-meta">
                      {row.showSession ? (
                        row.event.sessionId ? (
                          <Link
                            to={sessionPath(row.event.sessionId, { tab: 'activity', issueKey: issue.issueKey })}
                            className={textLinkClass('inline')}
                          >
                            <IdText>{shortId(row.event.sessionId)}</IdText>
                          </Link>
                        ) : (
                          <span className="text-text-muted">{m({ key: 'detail.host', params: {} })}</span>
                        )
                      ) : (
                        <span aria-label={m({ key: 'detail.sameSession', params: {} })} />
                      )}
                    </div>
                    <div
                      role="cell"
                      className="min-w-0 flex-1 basis-full text-text-secondary md:basis-0"
                      data-history-count={row.collapsedCount}
                    >
                      <span className="[overflow-wrap:anywhere]">{row.label}</span>
                      {row.showDeliveryTarget && row.deliveryTarget ? (
                        <span className="block text-meta text-text-muted" data-delivery-target>
                          {row.deliveryTarget}
                        </span>
                      ) : null}
                      {row.deliveryTarget && !row.showDeliveryTarget ? (
                        <span aria-label={m({ key: 'detail.sameDelivery', params: {} })} />
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
              {!historyOpen && history.length > HISTORY_PREVIEW ? (
                <div className="px-[16px]">
                  <TextLink intent="action" onClick={() => setHistoryOpen(true)}>
                    {m(message('problems.showRest', { n: history.length - HISTORY_PREVIEW }))}
                  </TextLink>
                </div>
              ) : null}
            </section>
            <div className="flex min-w-0 flex-col gap-[16px]">
              <section className="flex flex-col gap-[10px]" data-problem-state-log>
                <CardHeading>{m({ key: 'detail.stateLog', params: {} })}</CardHeading>
                <Timeline entries={stateEntries} label={m({ key: 'detail.stateLog', params: {} })} />
              </section>
              {perGroup.length > 0 ? (
                <section className="flex flex-col gap-[10px]" data-problem-group-counts>
                  <button
                    type="button"
                    aria-expanded={countsOpen}
                    onClick={() => setCountsOpen((value) => !value)}
                    className="flex items-baseline gap-[8px] text-left outline-none focus-visible:outline-2 focus-visible:outline-accent md:pointer-events-none"
                  >
                    <span className="self-center text-text-muted md:hidden">
                      {countsOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                    </span>
                    <CardHeading>{m({ key: 'detail.allGroupsCounts', params: {} })}</CardHeading>
                    <span className="text-row tabular-nums text-text-muted">{format.number(perGroup.length)}</span>
                  </button>
                  {countsOpen ? (
                    <>
                      <ul className="flex flex-col rounded-md border border-border bg-surface p-[4px]">
                        {shownGroups.map((entry) => (
                          <li
                            key={entry.agentGroupId}
                            className="flex h-[36px] items-center gap-[12px] rounded-sm px-[12px] text-row"
                          >
                            <Link to={groupPath(entry.agentGroupId)} className={textLinkClass('inline')}>
                              {names.agentGroupName(entry.agentGroupId) ?? entry.agentGroupId}
                            </Link>
                            <span className="ml-auto text-text-secondary">
                              {m({ key: 'detail.count', params: { n: entry.occurrenceCount } })}
                            </span>
                          </li>
                        ))}
                      </ul>
                      {!groupsOpen && perGroup.length > GROUPS_PREVIEW ? (
                        <div className="px-[16px]">
                          <TextLink intent="action" onClick={() => setGroupsOpen(true)}>
                            {m(message('detail.showRestGroups', { n: perGroup.length - GROUPS_PREVIEW }))}
                          </TextLink>
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </section>
              ) : null}
            </div>
          </div>
        </PageBody>
      </main>
    </PageScaffold>
  );
}
