import { BackLink } from '../../components/ui/BackLink';
import { Notice } from '../../components/ui/Notice';
import { Panel } from '../../components/ui/Panel';
import { Pill } from '../../components/ui/Pill';
import { StatusDot } from '../../components/ui/StatusDot';
import { TextLink, textLinkClass } from '../../components/ui/TextLink';
import type { ReactNode } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import type { ChronicleCheckViewBlock } from '../../../../src/shared/contracts/shared/chronicle-wire';
import {
  CheckIssueAnswer,
  ReopenIssue,
  SideFindings,
  UndoAnswer,
  answerLabel,
  autofixUndone,
  translator,
} from './CheckIssueAnswer';
import { CheckAssistantPanel } from './CheckAssistantPanel';
import { Quote } from './CheckViewBlocks';
import { FoldRow, HistoryCard, HistoryList, history } from './CheckIssueSide';

import { message } from '../../../../src/shared/i18n/messages';
import { PageScaffold } from '../../components/ui/PageScaffold';
import { Skeleton } from '../../components/ui/Notice';
import { useCheckAssistant } from '../../hooks/useCheckAssistant';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { useCheckIssue, type CheckIssue } from '../../hooks/useChronicleChecks';
import { useChronicleQuery } from '../../hooks/useChronicleQuery';
import { useMessage } from '../../i18n';
import { parseRuntimeTimestamp } from '../../lib/format';
import { shortDateTime, type MessageRenderer } from './auditShared';
import { issueOriginOf } from './checkShared';
import { conversationDay } from './fragmentLabels';
import { readView, type FragmentView } from './statementRead';

const OPEN = ['open', 'asked'];
const CLARIFICATIONS_LIST = '/m/chronicle/clarifications';
type Quoted = Extract<ChronicleCheckViewBlock, { kind: 'quote' }>;

export default function CheckIssuePage() {
  const { id = '' } = useParams();
  const requestId = /^\d+$/.test(id) ? Number(id) : null;
  const m = useMessage();
  const t = translator(m);
  const narrow = useNarrowScreen();
  const issue = useCheckIssue(requestId);
  const origin = issueOriginOf(useLocation().state);
  const back = origin ?? { to: CLARIFICATIONS_LIST, label: null };
  const data = issue.data;
  const view = data?.view ?? null;
  const open = data ? OPEN.includes(data.status) : false;
  const assistant = useCheckAssistant(data ? data.id : null, open, () => void issue.refresh());
  const logs = assistant.view?.logs ?? [];
  const assistantPanel =
    data && (open || logs.length > 0) ? <CheckAssistantPanel assistant={assistant} narrow={narrow} t={t} /> : null;
  const steps = data ? history(data, t, m, logs) : [];
  const answered = data?.answers.find((a) => a.state === 'applied') ?? null;
  const quotes = view ? view.blocks.filter((b): b is Quoted => b.kind === 'quote') : [];

  const title = data ? (view?.objectTitle ?? data.finding?.statement?.content ?? data.question) : '';
  const originLine = data
    ? originText(data, answered && !open ? { at: answered.appliedAt, label: answerLabel(answered, t) } : null, t)
    : '';
  const undoneCorrection = data ? autofixUndone(data) : false;
  const statusWord =
    data && undoneCorrection ? (
      <StatusDot tone="idle">{t('status.autofixUndone')}</StatusDot>
    ) : data && !open ? (
      <StatusDot tone={data.status === 'user_unknown' ? 'idle' : 'positive'}>
        {t(data.status === 'user_unknown' ? 'status.insufficient' : 'status.resolved')}
      </StatusDot>
    ) : (
      <StatusDot tone="warning">{m(message('chronicleChecks.status.user', {}))}</StatusDot>
    );
  const category = view
    ? view.customLabel || m(message(`chronicleAudit.category.${view.category ?? 'other'}` as const, {}))
    : null;

  const source = data ? (
    quotes.length > 0 ? (
      quotes.map((q, i) => <Quote key={i} block={q} t={t} />)
    ) : data.fragmentIds.length > 0 ? (
      <Sources data={data} m={m} />
    ) : null
  ) : null;

  return (
    <PageScaffold>
      <main className="mx-auto flex w-full max-w-[1440px] flex-col gap-[20px] px-[16px] pb-[40px] pt-[16px] md:px-[32px] md:pt-[26px]">
        <header className="flex flex-col gap-[6px]">
          <BackLink to={back.to}>{back.label ?? t('back')}</BackLink>
          {issue.loading && !data ? (
            <p className="py-10 text-row text-text-muted">{m(message('chronicleAuditor.loading', {}))}</p>
          ) : issue.error || !data ? (
            <Notice tone="error">
              <div className="flex flex-col gap-[6px]">
                <p>{m(message('chronicleChecks.issue.missing', {}))}</p>
                {issue.error ? (
                  <>
                    <TextLink intent="action" className="self-start" onClick={() => void issue.refresh()}>
                      {m(message('chronicleChecks.retry', {}))}
                    </TextLink>
                    <p className="font-mono text-meta text-text-muted">{issue.error}</p>
                  </>
                ) : null}
              </div>
            </Notice>
          ) : (
            <div className="flex flex-col gap-[12px] md:flex-row md:items-end md:justify-between">
              <div className="flex min-w-0 flex-col gap-[6px]">
                <div className="flex flex-wrap items-center gap-x-[10px] gap-y-[4px]">
                  {statusWord}
                  {category ? <Pill>{category}</Pill> : null}
                  {narrow ? null : <span className="text-meta text-text-muted">{originLine}</span>}
                </div>
                <h1 className="text-h1 font-semibold text-text [overflow-wrap:anywhere]">{title}</h1>
                {narrow ? <p className="text-meta text-text-muted">{originLine}</p> : null}
              </div>
              {!open && answered ? <UndoAnswer issue={data} refresh={issue.refresh} /> : null}
              {undoneCorrection ? <ReopenIssue issue={data} refresh={issue.refresh} /> : null}
            </div>
          )}
        </header>
        {data ? (
          <div className="flex flex-col gap-[24px] lg:flex-row lg:items-start">
            <div className="flex min-w-0 grow flex-col gap-[24px]">
              {narrow ? assistantPanel : null}
              {view ? (
                <CheckIssueAnswer key={`${data.id}:${view.source}`} issue={data} refresh={issue.refresh} />
              ) : null}
              <SideFindings issue={data} refresh={issue.refresh} />
              {narrow ? (
                <div className="flex flex-col border-b border-border">
                  {source ? (
                    <FoldRow title={t('quoteTitle')} summary="">
                      {source}
                    </FoldRow>
                  ) : null}
                  <FoldRow title={t('history')} summary={t('historySteps', { n: String(steps.length) })}>
                    <HistoryList rows={steps} />
                  </FoldRow>
                </div>
              ) : source ? (
                <section className="flex flex-col gap-[10px]">
                  <h2 className="text-[15px] font-semibold leading-[22px] text-text">{t('quoteTitle')}</h2>
                  {source}
                </section>
              ) : null}
            </div>
            {narrow ? null : (
              <aside className="flex w-full flex-col gap-[16px] lg:w-[380px] lg:shrink-0">
                {assistantPanel}
                <HistoryCard rows={steps} t={t} />
              </aside>
            )}
          </div>
        ) : null}
      </main>
    </PageScaffold>
  );
}

type Translate = ReturnType<typeof translator>;

function originText(data: CheckIssue, answered: { at: string | null; label: string } | null, t: Translate): string {
  if (answered) return t('origin.answered', { at: shortDateTime(answered.at), choice: answered.label });
  const parts: string[] = [];
  const created = parseRuntimeTimestamp(data.createdAt);
  if (created) {
    const days = Math.floor((Date.now() - created.getTime()) / 86_400_000);
    parts.push(days <= 0 ? t('origin.today') : t('origin.daysAgo', { n: String(days) }));
  }
  if (OPEN.includes(data.status)) {
    parts.push(data.askedCount > 0 ? t('origin.asked', { n: String(data.askedCount) }) : t('origin.notAsked'));
    const next = parseRuntimeTimestamp(data.nextAskAfter);
    if (next && next.getTime() > Date.now()) parts.push(t('origin.next', { when: shortDateTime(data.nextAskAfter) }));
  }
  return parts.join(t('sep'));
}

const EXCERPT_CHARS = 240;

function Sources({ data, m }: { data: CheckIssue; m: MessageRenderer }) {
  return (
    <Panel className="flex flex-col px-[16px]">
      {data.fragmentIds.map((fid) => (
        <SourceRow key={fid} fragmentId={fid} m={m} />
      ))}
    </Panel>
  );
}

function SourceRow({ fragmentId, m }: { fragmentId: number; m: MessageRenderer }) {
  const q = useChronicleQuery(`/api/chronicle/statement-fragments/${fragmentId}`);
  const fragment = readView<FragmentView>(q.payload, 'fragment')?.fragment;
  const day = conversationDay(fragment?.said_at);
  const body = fragment?.raw_text?.trim() ?? '';
  let text: ReactNode;
  if (q.error) {
    text = (
      <span className="flex flex-wrap items-baseline gap-x-[12px] gap-y-[2px]">
        <span className="text-danger-text">{m(message('chronicleAudit.evidenceFailed', { error: q.error }))}</span>
        <TextLink intent="action" onClick={() => void q.refresh()}>
          {m(message('chronicleChecks.retry', {}))}
        </TextLink>
      </span>
    );
  } else if (!fragment) {
    text = <Skeleton groups={[[240]]} label={m(message('chronicleAudit.evidenceLoading', {}))} className="py-[6px]" />;
  } else if (body) {
    text = m(
      message('chronicleChecks.issue.quote', {
        text: body.length > EXCERPT_CHARS ? `${body.slice(0, EXCERPT_CHARS)}…` : body,
      }),
    );
  } else {
    text = <span className="text-text-muted">{m(message('chronicleFragments.none', {}))}</span>;
  }
  return (
    <div className="flex flex-col gap-[4px] border-t border-border py-[14px] text-row first:border-t-0 md:flex-row md:items-baseline md:gap-[24px]">
      <span className="shrink-0 tabular-nums text-text-muted md:w-[110px]">{day}</span>
      <span className="min-w-0 flex-1 break-words text-text">{text}</span>
      <Link to={`/m/chronicle/fragment/${fragmentId}`} className={textLinkClass('inline', 'shrink-0 no-underline')}>
        {m(message('chronicleChecks.issue.openFragment', {}))}
      </Link>
    </div>
  );
}
