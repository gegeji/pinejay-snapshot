import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';

import type {
  ChronicleClarificationLean,
  ChronicleClarificationList,
  ChronicleClarificationListRow,
  ChronicleClarificationSegment,
  ChronicleClarificationTitle,
} from '../../../../src/shared/contracts/shared/chronicle-wire';
import {
  CHRONICLE_CLARIFICATION_CATEGORIES,
  CHRONICLE_CLARIFICATION_SEGMENTS,
} from '../../../../src/shared/contracts/shared/chronicle-wire';
import { formatNumber } from '../../../../src/shared/i18n/format';
import { message } from '../../../../src/shared/i18n/messages';
import { useLocale, useMessage } from '../../i18n';
import { BackLink } from '../../components/ui/BackLink';
import { Button } from '../../components/ui/Button';
import { ActionMenu, ActionMenuItem } from '../../components/ui/Menu';
import { SearchField } from '../../components/ui/TextField';
import { Notice } from '../../components/ui/Notice';
import { PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../../components/ui/TabCount';
import { TextLink } from '../../components/ui/TextLink';
import { useChronicleQuery } from '../../hooks/useChronicleQuery';
import { cn } from '../../lib/cn';
import { formatMonthDay } from './fragmentLabels';
import { postCheckAction } from './checkActions';
import { clarificationHref, IssueOriginProvider, useIssueLinkState } from './checkShared';
import { readView } from './statementRead';

type Render = ReturnType<typeof useMessage>;
type Group = ChronicleClarificationList['groups'][number];

const FIRST_ROWS = 3;
const NARROW_ROWS = 2;
const NARROW_OPEN_GROUPS = 2;
const PAGE = 100;
const RECORD_KINDS = ['entity', 'event', 'fragment'] as const;
const VERDICTS = ['clean', 'unsupported', 'wrong_holder', 'wrong_time', 'unclear'] as const;

function segmentFromParams(params: URLSearchParams): ChronicleClarificationSegment {
  const segment = CHRONICLE_CLARIFICATION_SEGMENTS.find((s) => s === params.get('segment'));
  if (segment) return segment;
  const status = params.get('status') ?? '';
  return ['resolved', 'dismissed', 'user_unknown', 'closed'].includes(status) ? 'handled' : 'decide';
}

function listPath(segment: ChronicleClarificationSegment, record: string, extra = ''): string {
  return `/api/chronicle/clarification-list?segment=${segment}${record}${extra}`;
}

function verdictLabel(m: Render, verdict: string): string {
  const known = VERDICTS.find((v) => v === verdict);
  return known ? m(message(`chronicleChecks.verdict.${known}` as const, {})) : verdict;
}

function titleText(m: Render, title: ChronicleClarificationTitle): string {
  return title.kind === 'pair'
    ? m(message('chronicleAudit.titlePair', { a: title.names[0], b: title.names[1] }))
    : title.text;
}

function leanText(m: Render, lean: ChronicleClarificationLean | null): string {
  if (!lean) return '';
  if (lean.kind === 'view') return lean.text;
  if (lean.kind === 'answered') return m(message('chronicleAudit.lean.answered', { text: lean.text }));
  if (lean.kind === 'models-agree')
    return m(message('chronicleAudit.lean.agree', { verdict: verdictLabel(m, lean.verdict) }));
  return m(
    message('chronicleAudit.lean.disagree', {
      first: verdictLabel(m, lean.first),
      review: verdictLabel(m, lean.review),
    }),
  );
}

function raisedText(m: Render, row: ChronicleClarificationListRow): string {
  const parts = /^(\d{2})-(\d{2})$/.exec(formatMonthDay(row.createdAt));
  if (!parts) return '';
  const month = Number(parts[1]);
  const date = Number(parts[2]);
  return row.askedCount
    ? m(message('chronicleAudit.raisedAsked', { month, day: date, n: row.askedCount }))
    : m(message('chronicleAudit.raised', { month, day: date }));
}

function RequestRow({ row, wideOnly }: { row: ChronicleClarificationListRow; wideOnly?: boolean }) {
  const m = useMessage();
  const issueState = useIssueLinkState();
  const lean =
    leanText(m, row.lean) ||
    (row.customLabel ? m(message('chronicleAudit.custom.row', { label: row.customLabel })) : '');
  const raised = raisedText(m, row);
  return (
    <Link
      to={clarificationHref(String(row.id))}
      state={issueState}
      data-clarification-row={row.id}
      className={cn(
        'focus-ring flex flex-col gap-[2px] rounded-sm px-[12px] py-[10px] outline-none hover:bg-hover',
        'md:h-[52px] md:flex-row md:items-center md:gap-[16px] md:py-0',
        wideOnly && 'max-md:hidden',
      )}
    >
      <span className="flex min-w-0 flex-col gap-[2px] md:grow">
        <span className="text-[14px] leading-[20px] text-text [overflow-wrap:anywhere] md:truncate md:text-row">
          {titleText(m, row.title)}
        </span>
        {lean ? <span className="text-meta text-text-muted md:truncate">{lean}</span> : null}
      </span>
      {raised ? (
        <span className="text-meta tabular-nums text-text-muted md:w-[200px] md:shrink-0 md:text-right">{raised}</span>
      ) : null}
    </Link>
  );
}

function MoreRows({
  segment,
  record,
  group,
  offset,
}: {
  segment: ChronicleClarificationSegment;
  record: string;
  group: Group;
  offset: number;
}) {
  const m = useMessage();
  const label = group.label ? `&label=${encodeURIComponent(group.label)}` : '';
  const { payload, loading, error, refresh } = useChronicleQuery(
    listPath(segment, record, `&category=${group.category}${label}&limit=${PAGE}&offset=${offset}`),
    { identityBound: true },
  );
  const rows = readView<ChronicleClarificationList>(payload, 'clarification-list')?.groups[0]?.rows ?? [];
  if (loading && !rows.length) {
    return <p className="px-[12px] py-[8px] text-row text-text-muted">{m(message('chronicleAudit.loading', {}))}</p>;
  }
  if (error) {
    return (
      <p className="px-[12px] py-[8px] text-row text-danger-text">
        {m(message('chronicleAudit.readFailed', { error }))}{' '}
        <TextLink intent="action" onClick={() => void refresh()}>
          {m(message('chronicleAudit.retry', {}))}
        </TextLink>
      </p>
    );
  }
  return (
    <>
      {rows.map((row) => (
        <RequestRow key={row.id} row={row} />
      ))}
    </>
  );
}

function GroupSection({
  group,
  index,
  last,
  segment,
  record,
  onChanged,
}: {
  group: Group;
  index: number;
  last: boolean;
  segment: ChronicleClarificationSegment;
  record: string;
  onChanged: () => void;
}) {
  const m = useMessage();
  const locale = useLocale();
  const [pages, setPages] = useState(0);
  const [opened, setOpened] = useState(index < NARROW_OPEN_GROUPS);
  const name = group.label ?? m(message(`chronicleAudit.category.${group.category}` as const, {}));
  const count = formatNumber(group.total, locale);
  const shown = group.rows.length;
  const read = shown + pages * PAGE;
  const showRest = (rest: number) => m(message('chronicleAudit.showRest', { n: rest }));
  return (
    <section
      data-clarification-group={group.category}
      className={cn(
        'flex flex-col',
        index > 0 && 'md:mt-[24px]',
        index > 0 && (opened || index === NARROW_OPEN_GROUPS) && 'max-md:mt-[16px]',
      )}
    >
      {!opened ? (
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setOpened(true)}
          className={cn(
            'focus-ring flex h-[48px] items-center gap-[8px] border-t border-border px-[4px] text-left outline-none md:hidden',
            last && 'border-b',
          )}
        >
          <span className="grow text-[15px] leading-[20px] text-text">{name}</span>
          <span className="text-row tabular-nums text-text-muted">{count}</span>
          <ChevronRight size={14} aria-hidden className="shrink-0 text-text-muted" />
        </button>
      ) : null}
      <div className={cn('flex flex-col gap-[8px]', !opened && 'max-md:hidden')}>
        <h2 className="flex items-baseline gap-[8px] px-[4px] md:px-0">
          <span className="text-[15px] font-semibold leading-[22px] text-text">{name}</span>
          <span className="text-row tabular-nums text-text-muted">{count}</span>
        </h2>
        {group.customLabels?.map((c) => (
          <CustomCategory key={c.label} label={c.label} total={c.total} onDone={onChanged} />
        ))}
        <div className="flex flex-col gap-[2px] rounded-md border border-border bg-surface p-[4px]">
          {group.rows.map((row, rowIndex) => (
            <RequestRow key={row.id} row={row} wideOnly={pages === 0 && rowIndex >= NARROW_ROWS} />
          ))}
          {Array.from({ length: pages }, (_, page) => (
            <MoreRows key={page} segment={segment} record={record} group={group} offset={shown + page * PAGE} />
          ))}
          {pages === 0 && group.total > NARROW_ROWS ? (
            <div className="px-[12px] py-[8px] text-[14px] leading-[20px] md:text-row">
              <TextLink intent="action" onClick={() => setPages(1)}>
                <span className="md:hidden">{showRest(group.total - Math.min(shown, NARROW_ROWS))}</span>
                <span className="max-md:hidden">{showRest(group.total - shown)}</span>
              </TextLink>
            </div>
          ) : null}
          {pages > 0 && read < group.total ? (
            <div className="px-[12px] py-[8px] text-[14px] leading-[20px] md:text-row">
              <TextLink intent="action" onClick={() => setPages(pages + 1)}>
                {showRest(group.total - read)}
              </TextLink>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function CustomCategory({ label, total, onDone }: { label: string; total: number; onDone: () => void }) {
  const m = useMessage();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const settle = async (body: Record<string, unknown>) => {
    setBusy(true);
    setFailed(false);
    try {
      await postCheckAction('categories', { label, ...body }, crypto.randomUUID());
      onDone();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      data-custom-category={label}
      className="flex flex-col gap-[8px] rounded-md border border-border bg-surface px-[14px] py-[10px] md:flex-row md:items-center md:gap-[10px]"
    >
      <p className="text-row text-text-secondary md:grow">
        {m(message('chronicleAudit.custom.hint', { n: String(total), label }))}
        {failed ? (
          <span className="ml-[8px] text-danger-text">{m(message('chronicleAudit.custom.failed', {}))}</span>
        ) : null}
      </p>
      <div className="flex items-center gap-[10px]">
        <Button size="sm" disabled={busy} onClick={() => void settle({ action: 'promote' })}>
          {m(message('chronicleAudit.custom.promote', {}))}
        </Button>
        <ActionMenu
          align="end"
          trigger={
            <button type="button" disabled={busy} className="text-row text-text-muted hover:text-text">
              {m(message('chronicleAudit.custom.merge', {}))}
            </button>
          }
        >
          {CHRONICLE_CLARIFICATION_CATEGORIES.filter((c) => c !== 'other').map((c) => (
            <ActionMenuItem key={c} onClick={() => void settle({ action: 'merge', category: c })}>
              {m(message(`chronicleAudit.category.${c}` as const, {}))}
            </ActionMenuItem>
          ))}
        </ActionMenu>
      </div>
    </div>
  );
}

const SEARCH_DELAY_MS = 250;

export default function AuditPage() {
  const m = useMessage();
  const locale = useLocale();
  const [searchParams, setSearchParams] = useSearchParams();
  const segment = segmentFromParams(searchParams);
  const recordKind = RECORD_KINDS.find((kind) => /^[1-9]\d*$/.test(searchParams.get(`${kind}_id`) ?? ''));
  const recordId = recordKind ? searchParams.get(`${recordKind}_id`) : null;
  const record = recordKind ? `&${recordKind}_id=${recordId}` : '';
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQ(typed.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [typed]);
  const search = q ? `&q=${encodeURIComponent(q)}` : '';
  const { payload, loading, error, refresh } = useChronicleQuery(
    listPath(segment, record, `&limit=${FIRST_ROWS}${search}`),
    { identityBound: true },
  );
  const list = readView<ChronicleClarificationList>(payload, 'clarification-list');
  const { payload: countsPayload } = useChronicleQuery(listPath('decide', record, '&limit=1'));
  const counts = (list ?? readView<ChronicleClarificationList>(countsPayload, 'clarification-list'))?.counts;

  const chooseSegment = (next: ChronicleClarificationSegment) => {
    const params = new URLSearchParams(searchParams);
    params.delete('status');
    params.set('segment', next);
    setSearchParams(params);
  };

  return (
    <IssueOriginProvider label={m(message('chronicleAudit.title', {}))}>
      <PageScaffold>
        <PageHeader
          eyebrow={<BackLink to="/m/chronicle/system-checks">{m(message('chronicleChecks.back', {}))}</BackLink>}
          title={m(message('chronicleAudit.title', {}))}
        >
          <div className="flex flex-col gap-[12px]">
            <div
              role="tablist"
              aria-label={m(message('chronicleAudit.tablistAria', {}))}
              className="flex gap-[20px] overflow-x-auto"
            >
              {CHRONICLE_CLARIFICATION_SEGMENTS.map((item) => (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  aria-selected={segment === item}
                  onClick={() => chooseSegment(item)}
                  className={cn(TAB_WITH_COUNT, tabClass(segment === item))}
                >
                  {m(message(`chronicleAudit.segment.${item}` as const, {}))}
                  {counts ? (
                    <>
                      {' '}
                      <TabCount>{formatNumber(counts[item], locale)}</TabCount>
                    </>
                  ) : null}
                </button>
              ))}
            </div>
            <SearchField
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              maxLength={100}
              placeholder={m(message('chronicleAudit.search.placeholder', {}))}
              aria-label={m(message('chronicleAudit.search.placeholder', {}))}
              wrapperClassName="w-full md:w-[320px]"
            />
            {recordKind ? (
              <Notice tone="info" className="self-start" data-record-filter>
                <span className="flex flex-wrap items-baseline gap-x-[16px]">
                  <span>
                    {m(
                      message('chronicleAudit.recordFilter.label', {
                        kind: m(message(`chronicleAudit.recordKind.${recordKind}` as const, {})),
                        id: recordId ?? '',
                      }),
                    )}
                  </span>
                  <TextLink
                    intent="action"
                    onClick={() => {
                      const next = new URLSearchParams(searchParams);
                      next.delete(`${recordKind}_id`);
                      setSearchParams(next);
                    }}
                  >
                    {m(message('chronicleAudit.recordFilter.clear', {}))}
                  </TextLink>
                </span>
              </Notice>
            ) : null}
          </div>
        </PageHeader>
        <main
          aria-label={m(message('chronicleAudit.listAria', {}))}
          className="mx-auto flex w-full max-w-[1504px] flex-col px-[12px] pb-[40px] md:px-[32px]"
        >
          {loading && !list ? (
            <p className="px-[4px] py-10 text-row text-text-muted md:px-0">
              {m(message('chronicleAudit.loading', {}))}
            </p>
          ) : error ? (
            <p className="px-[4px] py-10 text-row text-danger-text md:px-0">
              {m(message('chronicleAudit.readFailed', { error }))}{' '}
              <TextLink intent="action" onClick={() => void refresh()}>
                {m(message('chronicleAudit.retry', {}))}
              </TextLink>
            </p>
          ) : !list?.groups.length ? (
            <p className="px-[4px] py-10 text-row text-text-muted md:px-0">
              {q ? m(message('chronicleAudit.search.empty', { q })) : m(message('chronicleAudit.empty', {}))}
            </p>
          ) : (
            <div className="flex flex-col">
              {list.groups.map((group, index) => (
                <GroupSection
                  key={`${segment}-${q}-${group.category}-${group.label ?? ''}`}
                  group={group}
                  index={index}
                  last={index === list.groups.length - 1}
                  segment={segment}
                  record={`${record}${search}`}
                  onChanged={() => void refresh()}
                />
              ))}
            </div>
          )}
        </main>
      </PageScaffold>
    </IssueOriginProvider>
  );
}
