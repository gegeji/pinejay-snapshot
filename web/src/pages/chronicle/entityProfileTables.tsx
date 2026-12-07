import { message } from '../../../../src/shared/i18n/messages';
import { SummaryWord, parseEntityCheckRecords, summarize } from './entityCheckSummary';
import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { TextLink } from '../../components/ui/TextLink';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../../components/ui/TabCount';
import { useChronicleQuery, type QueryTable } from '../../hooks/useChronicleQuery';
import { useLocale, useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { formatCount } from './auditShared';
import { checkName, clarificationHref } from './checkShared';
import {
  NamedEntity,
  ReadStatus,
  fragmentHref,
  occurrenceHref,
  useStatementCopy,
  useStatementPhrase,
  validityText,
  type Statement,
} from './statementRead';
import { StatusDot } from '../../components/ui/StatusDot';

export interface ProfileAttribute {
  key: string;
  label: string;
  current: Statement[];
  history: Statement[];
  conflict: boolean;
  incoming?: boolean;
}

export const CARD = 'overflow-hidden rounded-md border border-border bg-surface';
const HEAD = 'text-[12px] leading-[16px] text-text-muted';

export function SectionTitle({
  title,
  count,
  warn = false,
  action,
}: {
  title: string;
  count?: string;
  warn?: boolean;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-end justify-between gap-4">
      <div className="flex items-baseline gap-2">
        <h2 className="text-h2 text-text">{title}</h2>
        {count !== undefined && (
          <span className="text-[13px] leading-4 tabular-nums text-text-muted">
            {warn ? <span aria-hidden className="mr-[5px] inline-block size-[7px] rounded-full bg-warning" /> : null}
            {count}
          </span>
        )}
      </div>
      {action}
    </div>
  );
}

export function Pager({
  offset,
  shown,
  total,
  pageSize,
  onPage,
  unit = 'statements',
  className,
}: {
  offset: number;
  shown: number;
  total: number;
  pageSize: number;
  onPage: (offset: number) => void;
  unit?: 'statements' | 'occurrences';
  className?: string;
}) {
  const t = useStatementCopy();
  const phrase = useStatementPhrase();
  const locale = useLocale();
  const n = (v: number) => formatCount(v, locale);
  const range = unit === 'occurrences' ? phrase.occurrencePageRange : phrase.pageRange;
  const page = (disabled: boolean, label: string, to: number) => (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onPage(to)}
      className={cn('text-[13px] leading-[18px]', disabled ? 'text-text-muted' : 'text-link')}
    >
      {label}
    </button>
  );
  return (
    <div className={cn('flex items-center justify-between gap-4 px-3 md:px-4', className)}>
      <span className="text-[12px] leading-[16px] text-text-muted">
        {range(n(shown ? offset + 1 : 0), n(offset + shown), n(total))}
      </span>
      <span className="flex gap-4">
        {page(offset <= 0, t('previous'), Math.max(0, offset - pageSize))}
        {page(offset + shown >= total, t('next'), offset + pageSize)}
      </span>
    </div>
  );
}

interface ProfileRow {
  attribute: ProfileAttribute;
  statement: Statement;
  history: Statement[];
  past: boolean;
}

function profileValidity(
  s: Pick<Statement, 'valid_from' | 'valid_to' | 'ended'>,
  t: ReturnType<typeof useStatementCopy>,
): string {
  if (!s.valid_from && !s.valid_to) return s.ended === 1 ? t('ended') : '';
  return validityText(s, t);
}

function profileRows(attributes: ProfileAttribute[]): ProfileRow[][] {
  return attributes.map((attribute) =>
    attribute.current.length
      ? attribute.current.map((statement, index) => ({
          attribute,
          statement,
          history: index === 0 ? attribute.history : [],
          past: false,
        }))
      : attribute.history.map((statement) => ({ attribute, statement, history: [], past: true })),
  );
}

export function ProfileTable({
  attributes,
  relations = false,
  checkRecords,
  showChecks,
  collapseAfter,
}: {
  attributes: ProfileAttribute[];
  relations?: boolean;
  checkRecords: QueryTable['rows'] | null | undefined;
  showChecks: boolean;
  collapseAfter?: number;
}) {
  const t = useStatementCopy();
  const phrase = useStatementPhrase();
  const locale = useLocale();
  const m = useMessage();
  const [expanded, setExpanded] = useState(false);
  const groups = profileRows(attributes);
  const hiddenGroups = collapseAfter !== undefined && !expanded ? Math.max(0, groups.length - collapseAfter) : 0;
  return (
    <div className={CARD}>
      <div className={cn(HEAD, 'hidden items-center gap-4 border-b border-border px-4 py-2 md:flex')}>
        <span className="w-[88px] shrink-0">{t(relations ? 'relations' : 'attribute')}</span>
        {relations && showChecks ? (
          <>
            <span className="min-w-0 flex-1">{m(message('checksHome.entity.col.statement', {}))}</span>
            <span className="w-[56px] shrink-0">{m(message('checksHome.entity.col.source', {}))}</span>
            <span className="w-[112px] shrink-0">{t('checks')}</span>
            <span className="w-[56px] shrink-0 text-right">{m(message('checksHome.entity.col.action', {}))}</span>
          </>
        ) : (
          <>
            <span className="min-w-0 flex-1">{t(relations ? 'counterpart' : 'content')}</span>
            <span className="w-20 shrink-0 whitespace-nowrap [&:lang(en)]:w-28">{t('holder')}</span>
            <span className="w-[140px] shrink-0">{t('valid')}</span>
            <span className="w-11 shrink-0 whitespace-nowrap text-right">{t('told')}</span>
            {showChecks && <span className="w-[112px] shrink-0">{t('checks')}</span>}
            <span className="w-[14px] shrink-0" />
          </>
        )}
      </div>
      {groups.map((rows, index) =>
        rows.map((row) =>
          relations && showChecks ? (
            <RelationCheckRow
              key={`${row.attribute.key}-${row.attribute.incoming ? 'in' : 'out'}-${row.statement.id}`}
              row={row}
              checkRecords={checkRecords}
              hiddenOnPhone={collapseAfter !== undefined && !expanded && index >= collapseAfter}
            />
          ) : (
            <ProfileStatementRow
              key={`${row.attribute.key}-${row.attribute.incoming ? 'in' : 'out'}-${row.statement.id}`}
              row={row}
              relations={relations}
              checkRecords={checkRecords}
              showChecks={showChecks}
              hiddenOnPhone={collapseAfter !== undefined && !expanded && index >= collapseAfter}
            />
          ),
        ),
      )}
      {hiddenGroups > 0 && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="flex w-full items-center gap-[6px] px-3 py-[9px] text-[13px] leading-[18px] text-text-secondary md:hidden"
        >
          <ChevronRight size={14} aria-hidden className="shrink-0 text-text-muted" />
          {phrase.showRemaining(formatCount(hiddenGroups, locale))}
        </button>
      )}
    </div>
  );
}

function RelationCheckRow({
  row,
  checkRecords,
  hiddenOnPhone,
}: {
  row: ProfileRow;
  checkRecords: QueryTable['rows'] | null | undefined;
  hiddenOnPhone: boolean;
}) {
  const t = useStatementCopy();
  const m = useMessage();
  const [open, setOpen] = useState(false);
  const { attribute, statement: s } = row;
  const records = parseEntityCheckRecords(checkRecords).filter((record) => record.statementId === s.id);
  const summary = summarize(records);
  const latest = [...records].sort((a, b) => b.checkedAt.localeCompare(a.checkedAt));
  const noted = latest.find((r) => r.note) ?? null;
  const concern = summary === 'asking' || summary === 'unproven' ? (noted?.note ?? null) : null;
  const told = [s, ...(s.retellings ?? [])];
  return (
    <div
      className={cn('border-b border-border last:border-b-0', hiddenOnPhone && 'max-md:hidden')}
      data-relation-row={s.id}
    >
      <div
        className={cn(
          'grid grid-cols-[60px_minmax(0,1fr)_auto] gap-x-3 gap-y-[3px] px-3 py-[9px] md:flex md:items-start md:gap-4 md:px-4',
          open && 'bg-accent-soft',
        )}
      >
        <span className="text-[13px] leading-[18px] text-text-secondary md:w-[88px] md:shrink-0">
          {attribute.label}
        </span>
        <div className="flex min-w-0 flex-col gap-[2px] md:flex-1">
          <span className="break-words text-[13px] leading-[18px] text-text">
            {s.content}
            {s.valid_to || s.ended === 1 ? (
              <span className="ml-2 text-[12px] leading-[16px] text-text-muted">{t('ended')}</span>
            ) : null}
          </span>
          {concern && !open ? (
            <span className="text-[12px] leading-[16px] text-text-muted [overflow-wrap:anywhere]">{concern}</span>
          ) : null}
        </div>
        <span className="font-mono text-[12px] leading-[18px] text-text-secondary max-md:col-start-2 md:w-[56px] md:shrink-0">
          <Link to={fragmentHref(s.fragment_id, s.id)} className="hover:underline">
            {String(s.said_at ?? '').slice(5, 10)}
          </Link>
        </span>
        <span className="text-[12px] leading-[18px] max-md:col-start-3 max-md:row-start-1 md:w-[112px] md:shrink-0">
          {checkRecords === undefined ? null : checkRecords === null ? (
            <span className="text-text-muted">{t('checksUnavailable')}</span>
          ) : (
            <SummaryWord summary={summary} m={m} />
          )}
        </span>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex items-center justify-end gap-[2px] text-[12px] leading-[18px] text-text-secondary max-md:col-start-3 md:w-[56px] md:shrink-0"
        >
          {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
          {m(message(open ? 'checksHome.entity.collapse' : 'checksHome.entity.expand', {}))}
        </button>
      </div>
      {open ? (
        <div
          className="flex flex-col gap-[6px] bg-accent-soft px-3 pb-3 pt-[2px] md:pl-[120px] md:pr-4"
          data-check-lines
        >
          {noted?.note ? (
            <p className="text-[13px] leading-[18px] text-text [overflow-wrap:anywhere]">{noted.note}</p>
          ) : null}
          {records.map((record, index) => (
            <Link
              key={`${record.kind}-${index}`}
              to={record.requestId !== null ? clarificationHref(record.requestId) : '/m/chronicle/system-checks'}
              className="text-[12px] leading-[16px] text-text-secondary hover:underline"
            >
              {m(
                message('checksHome.entity.recordLine', {
                  check: checkName(record.kind, m),
                  verdict: m(message(`checksHome.tab.${record.handling}`, {})),
                  at: record.checkedAt.slice(0, 10),
                }),
              )}
            </Link>
          ))}
          {told.map((telling) => (
            <div key={telling.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <span className="w-[84px] shrink-0 font-mono text-[12px] leading-[16px] text-text-muted">
                {telling.said_at}
              </span>
              <p className="min-w-0 flex-1 whitespace-pre-wrap text-[13px] leading-[18px] text-text-secondary">
                {telling.excerpt || t('unknown')}
              </p>
              <TextLink
                intent="go"
                to={fragmentHref(telling.fragment_id, telling.id)}
                className="shrink-0 text-[12px] leading-[16px]"
              >
                {t('openExcerpt')}
              </TextLink>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ProfileStatementRow({
  row,
  relations,
  checkRecords,
  showChecks,
  hiddenOnPhone,
}: {
  row: ProfileRow;
  relations: boolean;
  checkRecords: QueryTable['rows'] | null | undefined;
  showChecks: boolean;
  hiddenOnPhone: boolean;
}) {
  const t = useStatementCopy();
  const phrase = useStatementPhrase();
  const m = useMessage();
  const [open, setOpen] = useState(false);
  const { attribute, statement: s } = row;
  const valid = profileValidity(s, t);
  const ended = relations && Boolean(s.valid_to || s.ended === 1);
  const records = parseEntityCheckRecords(checkRecords).filter((record) => record.statementId === s.id);
  const told = [s, ...(s.retellings ?? [])];
  return (
    <div className={cn('border-b border-border last:border-b-0', hiddenOnPhone && 'max-md:hidden')}>
      <div
        className={cn(
          'grid grid-cols-[60px_minmax(0,1fr)_auto] gap-x-3 gap-y-[3px] px-3 py-[9px] md:flex md:items-start md:gap-4 md:px-4',
          open && 'bg-accent-soft',
        )}
      >
        <span className="text-[13px] leading-[18px] text-text-secondary md:order-1 md:w-[88px] md:shrink-0">
          {attribute.label}
        </span>
        <div className="flex min-w-0 flex-col gap-[2px] md:order-2 md:flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span
              className={cn(
                'min-w-0 break-words text-[13px] leading-[18px]',
                s.rank === 'deprecated' ? 'text-danger-text line-through' : 'text-text',
              )}
            >
              {attribute.incoming ? (
                <>
                  <NamedEntity id={s.subject_id} name={s.subject} fallback={s.content} />
                  {s.value ? `（${s.value}）` : ''}
                </>
              ) : s.object_id ? (
                <NamedEntity id={s.object_id} name={s.object} fallback={s.content} />
              ) : (
                s.content
              )}
            </span>
            {ended && <span className="text-[12px] leading-[16px] text-text-muted">{t('ended')}</span>}
          </div>
          {row.past && !ended && <span className="text-[12px] leading-[16px] text-text-muted">{t('history')}</span>}
          {row.history.map((h) => (
            <span key={h.id} className="text-[12px] leading-[16px] text-text-muted">
              {phrase.historyLine(
                [h.object_id ? h.object || h.content : h.content, h.valid_from || h.valid_to ? validityText(h, t) : '']
                  .filter(Boolean)
                  .join(t('detailJoin')),
              )}
            </span>
          ))}
          {attribute.conflict && !row.past && <StatusDot tone="warning">{t('conflict')}</StatusDot>}
          {s.hedged ? <span className="text-[12px] leading-[16px] text-text-muted">{t('hedged')}</span> : null}
        </div>
        {showChecks && (
          <div className="col-start-3 row-start-1 flex flex-col items-end gap-[2px] text-[12px] leading-4 md:order-6 md:w-[112px] md:shrink-0 md:items-start">
            {checkRecords === undefined ? null : checkRecords === null ? (
              <span className="text-text-muted">{t('checksUnavailable')}</span>
            ) : (
              <SummaryWord summary={summarize(records)} m={m} />
            )}
          </div>
        )}
        <div className="col-span-2 col-start-2 flex flex-wrap items-baseline gap-x-3 text-[12px] leading-[16px] text-text-muted md:contents">
          <span className="text-text-secondary md:order-3 md:w-20 md:shrink-0 md:text-[13px] md:leading-[18px] md:[&:lang(en)]:w-28">
            <span className="mr-1 text-text-muted md:hidden">{t('holder')}</span>
            <NamedEntity id={s.holder_id} name={s.holder} fallback={t('unknown')} />
          </span>
          <span
            className={cn(
              'font-mono md:order-4 md:w-[140px] md:shrink-0',
              valid ? 'text-text-secondary' : 'max-md:hidden',
            )}
          >
            {valid || t('dash')}
          </span>
          <span className="whitespace-nowrap md:order-5 md:w-11 md:shrink-0 md:text-right md:font-mono md:text-text-secondary">
            {s.mention_count != null ? phrase.times(s.mention_count) : t('dash')}
          </span>
          <button
            type="button"
            aria-expanded={open}
            aria-label={t(open ? 'collapse' : 'expand')}
            onClick={() => setOpen(!open)}
            className="ml-auto shrink-0 text-text-muted md:order-7 md:ml-0"
          >
            {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          </button>
        </div>
      </div>
      <div
        hidden={!open}
        className={cn(
          'flex flex-col gap-[6px] border-t border-border px-3 pb-3 pt-[10px] md:pl-[120px] md:pr-4',
          open ? 'bg-accent-soft' : 'bg-inset',
        )}
      >
        {showChecks && records.length ? (
          <div className="flex flex-col gap-[2px]" data-check-lines>
            {records.map((record, index) => (
              <Link
                key={`${record.kind}-${index}`}
                to={record.requestId !== null ? clarificationHref(record.requestId) : '/m/chronicle/system-checks'}
                className="text-[12px] leading-[16px] text-text-secondary hover:underline"
              >
                {m(
                  message('checksHome.entity.recordLine', {
                    check: checkName(record.kind, m),
                    verdict: m(message(`checksHome.tab.${record.handling}`, {})),
                    at: record.checkedAt.slice(0, 10),
                  }),
                )}
              </Link>
            ))}
          </div>
        ) : null}
        {told.map((telling) => (
          <div key={telling.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span className="w-[84px] shrink-0 font-mono text-[12px] leading-[16px] text-text-muted">
              {telling.said_at}
            </span>
            <p className="min-w-0 flex-1 whitespace-pre-wrap text-[13px] leading-[18px] text-text-secondary">
              {telling.excerpt || t('unknown')}
            </p>
            <TextLink
              intent="go"
              to={fragmentHref(telling.fragment_id, telling.id)}
              className="shrink-0 text-[12px] leading-[16px]"
            >
              {t('openExcerpt')}
            </TextLink>
          </div>
        ))}
      </div>
    </div>
  );
}

export const STATEMENT_SECTIONS = ['fact', 'happened', 'view', 'plan', 'mentioned_in'] as const;
export type StatementSection = (typeof STATEMENT_SECTIONS)[number];
const SECTION_LABEL = {
  fact: 'fact',
  happened: 'happenedKind',
  view: 'view',
  plan: 'plan',
  mentioned_in: 'mentionedIn',
} as const;
const STATEMENT_PAGE = 10;

export interface SectionPage<Row> {
  view: 'profile-section';
  rows: Row[];
  total: number;
  limit: number;
  offset: number;
  has_more: boolean;
}

export function readSection<Row>(payload: unknown): SectionPage<Row> | null {
  return payload &&
    typeof payload === 'object' &&
    (payload as { view?: unknown }).view === 'profile-section' &&
    Array.isArray((payload as { rows?: unknown }).rows)
    ? (payload as SectionPage<Row>)
    : null;
}

export function sectionPath(id: string, section: string, offset: number, limit: number, asOf: string): string {
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (asOf) query.set('as_of', asOf);
  return `/api/chronicle/profiles/${encodeURIComponent(id)}/sections/${section}?${query}`;
}

export function StatementTabs({
  id,
  asOf,
  counts,
}: {
  id: string;
  asOf: string;
  counts: Record<StatementSection, number>;
}) {
  const t = useStatementCopy();
  const locale = useLocale();
  const tabs = STATEMENT_SECTIONS.filter((section) => counts[section] > 0);
  const [chosen, setChosen] = useState<StatementSection | null>(null);
  const [offset, setOffset] = useState(0);
  const tab = chosen && tabs.includes(chosen) ? chosen : (tabs[0] ?? null);
  const query = useChronicleQuery(tab ? sectionPath(id, tab, offset, STATEMENT_PAGE, asOf) : null, {
    identityBound: true,
  });
  if (!tab) return null;
  const page = readSection<Statement>(query.payload);
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <SectionTitle
        title={t('title')}
        action={
          <TextLink
            intent="go"
            to={`/m/chronicle/statements?entity_id=${encodeURIComponent(id)}`}
            className="text-[13px] leading-[18px]"
          >
            {t('allStatements')}
          </TextLink>
        }
      />
      <div role="tablist" aria-label={t('title')} className="flex items-end gap-[20px] overflow-x-auto">
        {tabs.map((section) => (
          <button
            key={section}
            type="button"
            role="tab"
            aria-selected={section === tab}
            onClick={() => {
              setChosen(section);
              setOffset(0);
            }}
            className={cn(TAB_WITH_COUNT, tabClass(section === tab))}
          >
            <span>{t(SECTION_LABEL[section])}</span>
            <TabCount>{formatCount(counts[section], locale)}</TabCount>
          </button>
        ))}
      </div>
      <div role="tabpanel" className={CARD}>
        <div className={cn(HEAD, 'hidden items-center gap-4 border-b border-border px-4 py-2 md:flex')}>
          <span className="min-w-0 flex-1">{t('content')}</span>
          <span className="w-20 shrink-0 whitespace-nowrap [&:lang(en)]:w-28">{t('holder')}</span>
          <span className="w-[140px] shrink-0">{t('valid')}</span>
          <span className="w-[84px] shrink-0">{t('said')}</span>
          <span className="w-[72px] shrink-0 whitespace-nowrap [&:lang(en)]:w-24">{t('state')}</span>
          <span className="w-[14px] shrink-0" />
        </div>
        {page && !query.error ? (
          <>
            {page.rows.map((s) => (
              <StatementRow key={s.id} statement={s} entityId={Number(id)} mention={tab === 'mentioned_in'} />
            ))}
            <Pager
              offset={page.offset}
              shown={page.rows.length}
              total={page.total}
              pageSize={STATEMENT_PAGE}
              onPage={setOffset}
              className="py-[9px]"
            />
          </>
        ) : (
          <div className="px-4">
            <ReadStatus query={query} />
          </div>
        )}
      </div>
    </section>
  );
}

function StatementRow({
  statement: s,
  entityId,
  mention,
}: {
  statement: Statement;
  entityId: number;
  mention: boolean;
}) {
  const t = useStatementCopy();
  const [open, setOpen] = useState(false);
  const [params] = useSearchParams();
  const slice = params.get('as_of') ? `?${new URLSearchParams({ as_of: params.get('as_of')! })}` : '';
  const valid = profileValidity(s, t);
  const state =
    s.rank === 'deprecated'
      ? { text: t('deprecated'), tone: 'text-danger-text' }
      : s.rank === 'preferred'
        ? { text: t('preferred'), tone: 'text-text-secondary' }
        : s.hedged
          ? { text: t('hedged'), tone: 'text-text-muted' }
          : null;
  return (
    <div className="border-b border-border">
      <div
        className={cn(
          'flex flex-col gap-[3px] px-3 py-[9px] md:flex-row md:items-start md:gap-4 md:px-4',
          open && 'bg-hover',
        )}
      >
        <div className="flex min-w-0 flex-col gap-[2px] md:flex-1">
          <p
            className={cn(
              'break-words text-[13px] leading-[18px]',
              s.rank === 'deprecated' ? 'text-danger-text line-through' : 'text-text',
            )}
          >
            {s.content}
          </p>
          {mention ? (
            <span className="flex flex-wrap gap-[6px] text-[12px] leading-[16px] text-text-muted">
              {t('about')}
              <NamedEntity id={s.subject_id} name={s.subject} fallback={t('unknown')} />
            </span>
          ) : s.occurrence_id ? (
            <span className="flex flex-wrap gap-[6px] text-[12px] leading-[16px] text-text-muted">
              {t('belongs')}
              <TextLink intent="inline" to={`${occurrenceHref(s.occurrence_id)}${slice}`}>
                {s.occurrence_title || `#${s.occurrence_id}`}
              </TextLink>
            </span>
          ) : s.object_id && s.object_id !== entityId ? (
            <span className="flex flex-wrap gap-[6px] text-[12px] leading-[16px] text-text-muted">
              {t('involves')}
              <NamedEntity id={s.object_id} name={s.object} fallback={t('unknown')} />
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-baseline gap-x-3 text-[12px] leading-[16px] text-text-muted md:contents">
          <span className="text-text-secondary md:w-20 md:shrink-0 md:text-[13px] md:leading-[18px] md:[&:lang(en)]:w-28">
            <span className="mr-1 text-text-muted md:hidden">{t('holder')}</span>
            <NamedEntity id={s.holder_id} name={s.holder} fallback={t('unknown')} />
          </span>
          <span className={cn('font-mono md:w-[140px] md:shrink-0', valid ? 'text-text-secondary' : 'max-md:hidden')}>
            {valid || t('dash')}
          </span>
          <span className="whitespace-nowrap md:w-[84px] md:shrink-0 md:font-mono md:text-text-secondary">
            <span className="mr-1 font-sans text-text-muted md:hidden">{t('said')}</span>
            <span className="font-mono">{s.said_at || t('dash')}</span>
          </span>
          <span
            className={cn(
              'whitespace-nowrap md:w-[72px] md:shrink-0 md:[&:lang(en)]:w-24',
              state ? state.tone : 'max-md:hidden',
            )}
          >
            {state ? state.text : t('dash')}
          </span>
          <button
            type="button"
            aria-expanded={open}
            aria-label={t(open ? 'collapse' : 'expand')}
            onClick={() => setOpen(!open)}
            className="ml-auto shrink-0 text-text-muted md:ml-0"
          >
            {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          </button>
        </div>
      </div>
      <div
        hidden={!open}
        className="flex flex-col gap-[6px] border-t border-border bg-inset px-3 pb-3 pt-[10px] md:px-4"
      >
        <p className="whitespace-pre-wrap text-[13px] leading-[18px] text-text-secondary">
          {s.excerpt || t('unknown')}
        </p>
        <TextLink intent="go" to={fragmentHref(s.fragment_id, s.id)} className="self-start text-[12px] leading-[16px]">
          {t('openExcerpt')}
        </TextLink>
      </div>
    </div>
  );
}
