import { useRef, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { Link } from 'react-router-dom';

import type { ChronicleCheckPlanLine } from '../../../../src/shared/contracts/shared/chronicle-wire';
import { message, type SupportedLocale } from '../../../../src/shared/i18n/messages';
import { Button, buttonClass } from '../../components/ui/Button';
import { MetricCard, MetricGrid } from '../../components/ui/PageScaffold';
import { Panel } from '../../components/ui/Panel';
import { StatusDot } from '../../components/ui/StatusDot';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../../components/ui/TabCount';
import { TextLink } from '../../components/ui/TextLink';
import {
  FINDING_GROUPS,
  type BoardFinding,
  type FindingGroup,
  type InlineAnswers,
} from '../../hooks/useCheckFindingBoard';
import type { ChecksSummary, ProgressRow } from '../../hooks/useChecksHome';
import { cn } from '../../lib/cn';
import { formatCount, type MessageRenderer } from './auditShared';
import { refusal, translator } from './CheckIssueAnswer';
import { ChangeList } from './CheckViewBlocks';
import { postCheckAction } from './checkActions';
import { HandlingDot, finalConclusion, handlingOf, modelsLine, nextText, questionText } from './checkCases';
import { checkName, clarificationHref, useIssueLinkState } from './checkShared';

const SECTION_TITLE = 'text-h2 text-text';

function ageOf(at: string | null, m: MessageRenderer): string | null {
  if (!at) return null;
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return null;
  const days = Math.floor((Date.now() - t) / 86_400_000);
  return days <= 0 ? m(message('checksHome.age.today', {})) : m(message('checksHome.age.days', { n: String(days) }));
}

export function SummaryCards({
  summary,
  m,
  locale,
}: {
  summary: ChecksSummary;
  m: MessageRenderer;
  locale: SupportedLocale;
}) {
  const n = (v: number) => formatCount(v, locale);
  const states = summary.systemStates;
  const top = Object.entries(states).sort((a, b) => b[1] - a[1])[0]?.[0];
  const systemDetail =
    summary.system === 0
      ? m(message('checksHome.metric.none', {}))
      : top === 'review'
        ? m(message('checksHome.metric.systemSecond', {}))
        : top === 'held'
          ? m(message('checksHome.metric.systemAutofix', {}))
          : m(message('checksHome.metric.systemOther', {}));
  const oldest = ageOf(summary.waitingOldest, m);
  return (
    <div className="flex flex-col gap-[10px]" data-checks-summary>
      <MetricGrid>
        <MetricCard
          label={
            <StatusDot tone="warning" className="text-meta text-text-secondary">
              {m(message('checksHome.metric.waiting', {}))}
            </StatusDot>
          }
          value={n(summary.waiting)}
          detail={
            oldest
              ? m(message('checksHome.metric.waitingOldest', { age: oldest }))
              : m(message('checksHome.metric.none', {}))
          }
        />
        <MetricCard
          label={m(message('checksHome.metric.system', {}))}
          value={n(summary.system)}
          detail={systemDetail}
        />
        <MetricCard
          label={m(message('checksHome.metric.fixed', {}))}
          value={n(summary.fixed30d)}
          detail={m(
            message('checksHome.metric.fixedToday', { today: n(summary.fixedToday), limit: n(summary.fixedLimit) }),
          )}
        />
        <MetricCard
          label={m(message('checksHome.metric.verified', {}))}
          value={
            <>
              {n(summary.statementsChecked)}{' '}
              <span className="text-[13px] font-normal text-text-muted">
                {m(message('checksHome.metric.ofTotal', { total: n(summary.statementsTotal) }))}
              </span>
            </>
          }
          detail={m(
            message('checksHome.metric.verifiedSub', {
              holding: n(summary.statementsHolding),
              perDay: n(summary.statementsPerDay),
            }),
          )}
        />
      </MetricGrid>
      <div className="flex flex-wrap items-center justify-between gap-x-[16px] gap-y-[4px]">
        <StatusDot tone={summary.autofixPaused ? 'idle' : 'positive'} className="text-row text-text-secondary">
          {m(message(summary.autofixPaused ? 'checksHome.status.paused' : 'checksHome.status.on', {}))}
        </StatusDot>
      </div>
    </div>
  );
}

export function statementTitle(f: BoardFinding, m: MessageRenderer): string {
  return (
    f.source?.content ??
    (f.statementId !== null
      ? m(message('chronicleChecks.findings.statementId', { id: f.statementId }))
      : (f.question ?? ''))
  );
}

function statementHref(f: BoardFinding): string | null {
  if (f.fragmentId === null) return null;
  return `/m/chronicle/fragment/${f.fragmentId}${f.statementId ? `#statement-${f.statementId}` : ''}`;
}

function contextText(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const v = o.summary ?? o.reason ?? o.why;
    return typeof v === 'string' ? v : null;
  } catch {
    return raw;
  }
}

type InlineKind = 'yes' | 'no' | 'unsure';
type Phase =
  | { at: 'idle' }
  | { at: 'busy'; kind: InlineKind }
  | { at: 'preview'; kind: InlineKind; answerId: number; lines: ChronicleCheckPlanLine[] }
  | { at: 'confirming'; answerId: number; lines: ChronicleCheckPlanLine[] }
  | { at: 'fallback'; reason: string };
interface Handled {
  row: BoardFinding;
  at: number;
  undo: boolean;
}

const INLINE_WORDS: Record<
  InlineKind,
  'checksHome.waiting.yes' | 'checksHome.waiting.no' | 'checksHome.waiting.unknown'
> = {
  yes: 'checksHome.waiting.yes',
  no: 'checksHome.waiting.no',
  unsure: 'checksHome.waiting.unknown',
};

function withHandled(rows: BoardFinding[], handled: Map<number, Handled>): BoardFinding[] {
  const out = rows.filter((r) => r.requestId === null || !handled.has(r.requestId));
  for (const h of [...handled.values()].sort((a, b) => a.at - b.at)) out.splice(Math.min(h.at, out.length), 0, h.row);
  return out;
}

export function WaitingList({
  rows,
  total,
  m,
  onChanged = () => undefined,
}: {
  rows: BoardFinding[];
  total: number;
  m: MessageRenderer;
  onChanged?: () => void;
}) {
  const [all, setAll] = useState(false);
  const [handled, setHandled] = useState<Map<number, Handled>>(new Map());
  const list = withHandled(rows, handled);
  if (list.length === 0) return null;
  const shown = all ? list : list.slice(0, 3);
  return (
    <section className="flex flex-col gap-[10px]" data-checks-waiting>
      <div className="flex items-baseline gap-[8px]">
        <h2 className={SECTION_TITLE}>{m(message('checksHome.waiting.title', {}))}</h2>
        <span className="text-row tabular-nums text-text-muted">{total}</span>
      </div>
      <Panel className="flex flex-col p-[4px]">
        {shown.map((f, i) => (
          <WaitingRow
            key={f.requestId ?? i}
            row={f}
            first={i === 0}
            handled={f.requestId !== null ? (handled.get(f.requestId) ?? null) : null}
            onHandled={(undo) => {
              if (f.requestId === null) return;
              setHandled((h) => new Map(h).set(f.requestId!, { row: f, at: list.indexOf(f), undo }));
              onChanged();
            }}
            onReopened={() => {
              setHandled((h) => {
                const next = new Map(h);
                next.delete(f.requestId!);
                return next;
              });
              onChanged();
            }}
            m={m}
          />
        ))}
      </Panel>
      {!all && list.length > 3 ? (
        <TextLink intent="action" className="self-start" onClick={() => setAll(true)}>
          {m(message('checksHome.waiting.more', { n: String(list.length - 3) }))}
        </TextLink>
      ) : null}
    </section>
  );
}

function WaitingRow({
  row: f,
  first,
  handled,
  onHandled,
  onReopened,
  m,
}: {
  row: BoardFinding;
  first: boolean;
  handled: Handled | null;
  onHandled: (undo: boolean) => void;
  onReopened: () => void;
  m: MessageRenderer;
}) {
  const t = translator(m);
  const issueState = useIssueLinkState();
  const [phase, setPhase] = useState<Phase>({ at: 'idle' });
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);
  const href = f.requestId !== null ? clarificationHref(String(f.requestId)) : null;
  const context = contextText(f.context);
  const check = f.kind ? checkName(f.kind, m) : null;
  const inline: InlineAnswers | null = f.inline ?? null;
  const id = f.requestId;

  const fallback = (e: unknown) => setPhase({ at: 'fallback', reason: refusal(e, t) });
  async function apply(answerId: number, undo: boolean) {
    const done = await postCheckAction(`issues/${id}/apply-draft`, { answerId }, crypto.randomUUID());
    if (done.state !== 'applied') throw new Error('CHECK_NOT_APPLIED');
    setPhase({ at: 'idle' });
    onHandled(undo);
  }
  async function choose(kind: InlineKind) {
    if (!inline || id === null || phase.at !== 'idle') return;
    const option = kind === 'yes' ? inline.yes : kind === 'no' ? inline.no : inline.unsure;
    if (!option) return;
    setPhase({ at: 'busy', kind });
    try {
      const shown = (await postCheckAction(
        `issues/${id}/choose`,
        { revision: inline.revision, choice: { kind: 'option', source: inline.source, option } },
        crypto.randomUUID(),
      )) as { state?: string; answerId?: number; lines?: ChronicleCheckPlanLine[] };
      if (shown.state !== 'preview' || !shown.answerId) throw new Error('CHECK_NO_PREVIEW');
      if (kind === 'unsure') await apply(shown.answerId, true);
      else setPhase({ at: 'preview', kind, answerId: shown.answerId, lines: shown.lines ?? [] });
    } catch (e) {
      fallback(e);
    }
  }
  async function confirm() {
    if (phase.at !== 'preview') return;
    setPhase({ at: 'confirming', answerId: phase.answerId, lines: phase.lines });
    try {
      await apply(phase.answerId, true);
    } catch (e) {
      fallback(e);
    }
  }
  async function cancel() {
    if (phase.at !== 'preview') return;
    const answerId = phase.answerId;
    setPhase({ at: 'idle' });
    await postCheckAction(`issues/${id}/undo-answer`, { answerId }, crypto.randomUUID()).catch(() => undefined);
  }
  async function undo() {
    if (id === null || undoing) return;
    setUndoing(true);
    setUndoError(null);
    try {
      await postCheckAction(`issues/${id}/undo-answer`, {}, crypto.randomUUID());
      onReopened();
    } catch (e) {
      setUndoError(refusal(e, t));
    } finally {
      setUndoing(false);
    }
  }

  const busy = phase.at === 'busy' || phase.at === 'confirming';
  const answerLink = (label: string) =>
    href ? (
      <Link
        to={href}
        state={issueState}
        className={buttonClass({ size: 'sm', className: 'shrink-0 self-start md:mt-[2px]' })}
      >
        {label}
      </Link>
    ) : null;
  let action: ReactNode;
  if (handled)
    action = (
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-[12px] gap-y-[4px] md:pt-[2px]">
        <StatusDot tone="positive" className="text-row text-text-secondary">
          {m(message('checksHome.waiting.handled', {}))}
        </StatusDot>
        {handled.undo ? (
          <TextLink intent="action" onClick={() => void undo()} disabled={undoing}>
            {t(undoing ? 'undoing' : 'undo')}
          </TextLink>
        ) : null}
      </div>
    );
  else if (phase.at === 'fallback') action = answerLink(m(message('checksHome.waiting.openAnswer', {})));
  else if (inline && phase.at !== 'preview' && phase.at !== 'confirming')
    action = (
      <div className="flex shrink-0 flex-wrap gap-[8px] md:pt-[2px]" data-inline-answer>
        {(['yes', 'no', 'unsure'] as const)
          .filter((k) => k !== 'unsure' || inline.unsure !== null)
          .map((k) => (
            <Button
              key={k}
              size="sm"
              variant={k === 'unsure' ? 'ghost' : 'secondary'}
              disabled={busy}
              busy={phase.at === 'busy' && phase.kind === k}
              data-inline-option={k}
              onClick={() => void choose(k)}
            >
              {m(message(INLINE_WORDS[k], {}))}
            </Button>
          ))}
      </div>
    );
  else if (!inline) action = answerLink(m(message('checksHome.waiting.answer', {})));

  const preview = phase.at === 'preview' || phase.at === 'confirming' ? phase : null;
  const note = phase.at === 'fallback' ? phase.reason : handled ? undoError : null;
  return (
    <div
      data-waiting-row={f.requestId ?? undefined}
      data-inline-phase={handled ? 'handled' : phase.at}
      className={cn('flex flex-col gap-[10px] px-[12px] py-[12px]', !first && 'border-t border-border')}
    >
      <div className="flex flex-col gap-[10px] md:flex-row md:items-start md:gap-[24px]">
        <div className="flex min-w-0 grow flex-col gap-[4px]">
          <p className="text-[14px] font-medium leading-[20px] text-text [overflow-wrap:anywhere]">
            {inline?.question ?? f.question}
          </p>
          {context ? <p className="text-row text-text-secondary [overflow-wrap:anywhere]">{context}</p> : null}
          <p className="flex flex-wrap items-baseline gap-x-[6px] text-meta text-text-muted">
            {check ? <span>{m(message('checksHome.waiting.from', { check }))}</span> : null}
            {f.statementId ? <span>{statementTitle(f, m)}</span> : null}
            {href ? (
              <TextLink intent="go" to={href} state={issueState}>
                {m(message('checksHome.waiting.evidence', {}))}
              </TextLink>
            ) : null}
          </p>
        </div>
        {action}
      </div>
      {note ? (
        <p role="alert" className="text-meta text-danger-text md:text-right">
          {note}
        </p>
      ) : null}
      {preview ? (
        <div className="flex flex-col gap-[10px]" data-inline-preview>
          <ChangeList lines={preview.lines} t={t} m={m} />
          <div className="flex flex-wrap gap-[8px] md:justify-end">
            <Button size="sm" disabled={busy} onClick={() => void cancel()}>
              {m(message('chronicleChecks.action.cancel', {}))}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              busy={phase.at === 'confirming'}
              onClick={() => void confirm()}
            >
              {t('applyDraft')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

const ALWAYS = ['all', 'with_user', 'system', 'fixed', 'upheld', 'shelved'];

export function FindingsTable({
  findings,
  counts,
  remaining,
  group,
  onGroup,
  onMore,
  onUndo,
  m,
  locale,
}: {
  findings: BoardFinding[];
  counts: Record<FindingGroup, number>;
  remaining: number;
  group: FindingGroup;
  onGroup: (g: FindingGroup) => void;
  onMore: () => void;
  onUndo: (f: BoardFinding) => void;
  m: MessageRenderer;
  locale: SupportedLocale;
}) {
  const issueState = useIssueLinkState();
  const strip = useRef<HTMLDivElement>(null);
  const tabs = FINDING_GROUPS.filter((g) => ALWAYS.includes(g) || counts[g] > 0);
  const head = 'text-meta text-text-muted';
  return (
    <section className="flex flex-col gap-[10px]" data-checks-findings>
      <div className="flex items-baseline gap-[8px]">
        <h2 className={SECTION_TITLE}>{m(message('checksHome.findings.title', {}))}</h2>
        <span className="text-row text-text-muted">
          {m(message('checksHome.findings.window', { n: formatCount(counts.all, locale) }))}
        </span>
      </div>
      <div className="relative flex items-center">
        <div
          ref={strip}
          role="tablist"
          aria-label={m(message('checksHome.findings.title', {}))}
          className="flex min-w-0 grow gap-[20px] overflow-x-auto [scrollbar-width:none]"
        >
          {tabs.map((key) => (
            <button
              key={key}
              role="tab"
              type="button"
              data-tab={key}
              aria-selected={group === key}
              onClick={() => onGroup(key)}
              className={cn(TAB_WITH_COUNT, tabClass(group === key), 'shrink-0 whitespace-nowrap')}
            >
              {m(message(`checksHome.tab.${key}`, {}))} <TabCount>{formatCount(counts[key], locale)}</TabCount>
            </button>
          ))}
        </div>
        <button
          type="button"
          aria-hidden
          tabIndex={-1}
          onClick={() => strip.current?.scrollBy({ left: 160, behavior: 'smooth' })}
          className="ml-[4px] shrink-0 text-text-muted md:hidden"
        >
          <ChevronRight size={16} />
        </button>
      </div>
      <Panel className="flex flex-col p-[4px]">
        <div className={cn('hidden gap-[16px] px-[12px] py-[10px] lg:flex', head)}>
          <span className="w-[112px] shrink-0">{m(message('checksHome.col.status', {}))}</span>
          <span className="min-w-0 grow">{m(message('checksHome.col.object', {}))}</span>
          <span className="w-[300px] shrink-0">{m(message('checksHome.col.next', {}))}</span>
          <span className="w-[64px] shrink-0 text-right">{m(message('checksHome.col.action', {}))}</span>
        </div>
        {findings.length === 0 ? (
          <p className="px-[12px] py-[12px] text-row text-text-muted" data-findings-empty>
            {m(message('checksHome.findings.empty', {}))}
          </p>
        ) : null}
        {findings.map((f, i) => {
          const handling = handlingOf(f);
          const href = statementHref(f);
          const conclusion = finalConclusion(f, m);
          const reason = handling === 'upheld' ? null : f.note;
          const answerable =
            handling === 'with_user' && f.requestId !== null && ['open', 'asked'].includes(f.requestStatus ?? '');
          const provenance = [
            f.kind ? checkName(f.kind, m) : null,
            f.source?.excerpt ? m(message('checksHome.source.own', { text: f.source.excerpt })) : null,
            modelsLine(f, m),
          ]
            .filter(Boolean)
            .join(m(message('checksHome.sep.clause', {})));
          const action =
            handling === 'fixed' ? (
              <TextLink intent="action" onClick={() => onUndo(f)}>
                {m(message('checksHome.action.undo', {}))}
              </TextLink>
            ) : answerable ? (
              <TextLink intent="inline" to={clarificationHref(String(f.requestId))} state={issueState}>
                {m(message('checksHome.action.answer', {}))}
              </TextLink>
            ) : null;
          return (
            <div
              key={f.recordId ?? i}
              data-finding-row={f.recordId ?? undefined}
              data-handling-state={handling}
              className={cn(
                'flex flex-col gap-[4px] px-[12px] py-[10px] lg:flex-row lg:items-start lg:gap-[16px]',
                i > 0 && 'max-lg:border-t max-lg:border-border',
              )}
            >
              <div className="flex items-center justify-between gap-[12px] lg:w-[112px] lg:shrink-0">
                <HandlingDot handling={handling} m={m} />
                <span className="lg:hidden">{action}</span>
              </div>
              <div className="flex min-w-0 grow flex-col gap-[2px]">
                {href ? (
                  <Link to={href} className="text-row text-link [overflow-wrap:anywhere] hover:underline">
                    {statementTitle(f, m)}
                  </Link>
                ) : (
                  <span className="text-row text-text">{statementTitle(f, m)}</span>
                )}
                <p className="text-row text-text [overflow-wrap:anywhere]">
                  {questionText(f, m)}
                  <span className="font-semibold">
                    {reason ? m(message('checksHome.conclusion.withReason', { word: conclusion, reason })) : conclusion}
                  </span>
                </p>
                {provenance ? <p className="text-meta text-text-muted [overflow-wrap:anywhere]">{provenance}</p> : null}
                <p className="text-meta text-text-secondary lg:hidden">
                  {m(message('checksHome.nextLine', { text: nextText(f, m) }))}
                </p>
              </div>
              <div className="hidden w-[300px] shrink-0 text-row text-text-secondary lg:block">{nextText(f, m)}</div>
              <div className="hidden w-[64px] shrink-0 text-right text-row lg:block">{action}</div>
            </div>
          );
        })}
        {remaining > 0 ? (
          <div className="px-[12px] pb-[10px] pt-[8px]">
            <TextLink intent="action" onClick={onMore}>
              {m(message('checksHome.findings.more', { n: formatCount(remaining, locale) }))}
            </TextLink>
          </div>
        ) : null}
      </Panel>
    </section>
  );
}

function bucketLine(row: ProgressRow, m: MessageRenderer, n: (v: number) => string): string {
  const b = (k: string) => row.buckets[k] ?? 0;
  return m(
    message('checksHome.sum.suspects', {
      clean: n(b('cleared')),
      fixed: n(b('fixed')),
      asked: n(b('asked')),
      handling: n(b('open') + b('working') + b('review') + b('held')),
    }),
  );
}

function whenText(at: string | null, m: MessageRenderer): string {
  if (!at) return '';
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return m(message('checksHome.age.today', {}));
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function ProgressTable({
  rows,
  m,
  locale,
  narrow,
}: {
  rows: ProgressRow[];
  m: MessageRenderer;
  locale: SupportedLocale;
  narrow: boolean;
}) {
  const [all, setAll] = useState(false);
  const n = (v: number) => formatCount(v, locale);
  const shown = narrow && !all ? rows.slice(0, 2) : rows;
  const head = 'text-meta text-text-muted';
  return (
    <section className="flex flex-col gap-[10px]" data-checks-progress>
      <h2 className={SECTION_TITLE}>{m(message('checksHome.progress.title', {}))}</h2>
      <Panel className="flex flex-col p-[4px]">
        <div className={cn('hidden gap-[16px] px-[12px] py-[10px] md:flex', head)}>
          <span className="w-[96px] shrink-0">{m(message('checksHome.progress.col.check', {}))}</span>
          <span className="w-[150px] shrink-0">{m(message('checksHome.progress.col.progress', {}))}</span>
          <span className="w-[120px] shrink-0 text-right">{m(message('checksHome.progress.col.done', {}))}</span>
          <span className="min-w-0 grow">{m(message('checksHome.progress.col.latest', {}))}</span>
          <span className="w-[56px] shrink-0 text-right">{m(message('checksHome.progress.col.when', {}))}</span>
        </div>
        {shown.map((r) => {
          const ratio = r.total > 0 ? Math.min(1, r.covered / r.total) : 0;
          const complete = r.total > 0 && r.covered >= r.total;
          const bar = (
            <span className="flex h-[4px] w-full overflow-hidden rounded-pill bg-hover md:w-[150px] md:shrink-0">
              <span
                className={cn('h-full rounded-pill', complete ? 'bg-positive' : 'bg-accent')}
                style={{ width: `${Math.max(ratio * 100, r.covered > 0 ? 3 : 0)}%` }}
              />
            </span>
          );
          return (
            <div
              key={r.group}
              data-progress-row={r.group}
              className="flex flex-col gap-[6px] px-[12px] py-[10px] md:flex-row md:items-center md:gap-[16px]"
            >
              <div className="flex items-baseline justify-between gap-[12px] md:contents">
                <span className="text-row font-medium text-text md:w-[96px] md:shrink-0">
                  {m(message(`checksHome.group.${r.group}`, {}))}
                </span>
                <span className="text-row tabular-nums text-text md:order-3 md:w-[120px] md:shrink-0 md:text-right">
                  {m(message('checksHome.progress.ratio', { done: n(r.covered), total: n(r.total) }))}
                </span>
              </div>
              <span className="md:order-2">{bar}</span>
              <span className="min-w-0 text-row text-text-secondary md:order-4 md:grow">{bucketLine(r, m, n)}</span>
              <span className="hidden w-[56px] shrink-0 text-right text-row text-text-muted md:order-5 md:block">
                {whenText(r.lastCheckedAt, m)}
              </span>
            </div>
          );
        })}
        {narrow && !all && rows.length > 2 ? (
          <button
            type="button"
            onClick={() => setAll(true)}
            className="flex items-center gap-[6px] px-[12px] py-[10px] text-row text-text-secondary"
          >
            <ChevronRight size={14} aria-hidden className="text-text-muted" />
            {m(message('checksHome.progress.more', {}))}
          </button>
        ) : null}
      </Panel>
    </section>
  );
}
