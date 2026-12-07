import { useEffect, useRef, useState, type ReactNode } from 'react';
import { TextLink } from '../../components/ui/TextLink';
import { DisclosureToggle } from '../../components/ui/DisclosureToggle';
import { Link, useSearchParams } from 'react-router-dom';
import { ChevronDown } from 'lucide-react';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { message } from '../../../../src/shared/i18n/messages';
import { chronicleStatementsCopyDefinitions } from '../../../../src/shared/i18n/chronicle-statements-copy';
import { useMessage } from '../../i18n';
import { PageScaffold, PageBody, PageHeader } from '../../components/ui/PageScaffold';
import { isQueryTable, useChronicleQuery, type ChronicleQueryState } from '../../hooks/useChronicleQuery';
import './statementRead.css';

export function FilterDropdown({
  label,
  value,
  onOpenChange,
  children,
}: {
  label: string;
  value: string;
  onOpenChange?: (open: boolean) => void;
  children: (close: () => void) => ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const [left, setLeft] = useState(0);
  const close = () => {
    if (ref.current) {
      ref.current.open = false;
      ref.current.querySelector('summary')?.focus();
    }
  };
  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: Event) => {
      if (ref.current && event.target instanceof Node && !ref.current.contains(event.target)) ref.current.open = false;
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
    };
  }, [open]);
  return (
    <details
      ref={ref}
      className="chronicle-filter relative"
      onToggle={(e) => {
        const expanded = e.currentTarget.open;
        setOpen(expanded);
        onOpenChange?.(expanded);
        if (expanded) setLeft(Math.min(0, window.innerWidth - e.currentTarget.getBoundingClientRect().left - 296));
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
    >
      <summary aria-label={label} className="chronicle-filter-trigger">
        <span className="shrink-0 text-[12px] leading-[16px] text-text-muted">{label}</span>
        <span className="min-w-0 truncate text-[13px] leading-[18px] text-text">{value}</span>
        <ChevronDown size={14} className="shrink-0 text-text-muted" aria-hidden="true" focusable="false" />
      </summary>
      <div
        style={{ left }}
        className="absolute top-full z-20 mt-1 flex w-[280px] max-w-[calc(100vw-48px)] flex-col gap-2 rounded-lg border border-border-strong bg-surface p-3 shadow-lg"
      >
        {children(close)}
      </div>
    </details>
  );
}

export function EntityFilter({
  label,
  value,
  type = '',
  onChange,
}: {
  label: string;
  value: string;
  type?: string;
  onChange: (value: string) => void;
}) {
  const t = useStatementCopy();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [selection, setSelection] = useState<{ id: string; name: string }>();
  const query = useChronicleQuery(
    open
      ? `/api/chronicle/entities?${new URLSearchParams({ q: search, type, limit: '51', offset: String(offset) })}`
      : null,
    { identityBound: true },
  );
  const selectedQuery = useChronicleQuery(value ? `/api/chronicle/profiles/${encodeURIComponent(value)}` : null, {
    identityBound: true,
  });
  const selected = selectedQuery.payload as { entity?: { display_name?: string } } | null;
  const data = isQueryTable(query.payload) ? query.payload : null;
  const choose = (id: string, name: string) => {
    setSelection({ id, name });
    onChange(id);
  };
  return (
    <FilterDropdown
      label={label}
      value={
        value ? (selection?.id === value ? selection.name : selected?.entity?.display_name || `#${value}`) : t('all')
      }
      onOpenChange={setOpen}
    >
      {(close) => (
        <>
          <input
            type="search"
            aria-label={`${label} ${t('search')}`}
            value={search}
            placeholder={t('search')}
            onChange={(e) => {
              setSearch(e.target.value);
              setOffset(0);
            }}
            className="min-w-0 rounded-sm border border-border bg-canvas px-3 py-2"
          />
          <button
            type="button"
            className="py-2 text-left text-link"
            onClick={() => {
              choose('', '');
              close();
            }}
          >
            {t('all')}
          </button>
          {data && !query.error ? (
            <>
              <div className="max-h-64 overflow-y-auto">
                {data.rows.slice(0, 50).map((row) => (
                  <button
                    key={String(row.id)}
                    type="button"
                    className="block w-full rounded px-2 py-2 text-left hover:bg-item-current"
                    aria-pressed={value === String(row.id)}
                    onClick={() => {
                      choose(String(row.id), String(row.display_name));
                      close();
                    }}
                  >
                    {String(row.display_name)}
                  </button>
                ))}
              </div>
              {!data.rows.length && <p className="text-text-muted">{t('empty')}</p>}
              <nav className="flex justify-between gap-3">
                <button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 50))}>
                  {t('previous')}
                </button>
                <button disabled={data.rows.length <= 50} onClick={() => setOffset(offset + 50)}>
                  {t('next')}
                </button>
              </nav>
            </>
          ) : (
            <ReadStatus query={query} />
          )}
        </>
      )}
    </FilterDropdown>
  );
}

export type CopyName = keyof typeof chronicleStatementsCopyDefinitions extends `chronicleStatements.${infer K}`
  ? K
  : never;
type PhraseName =
  | 'count'
  | 'failed'
  | 'fragmentCount'
  | 'previousDay'
  | 'nextDay'
  | 'relatedStatementsLink'
  | 'nameBy'
  | 'pageRange'
  | 'occurrencePageRange'
  | 'times'
  | 'statementTally'
  | 'occurrenceTally'
  | 'partsGap'
  | 'partsDays'
  | 'containsParts'
  | 'periodUncertain'
  | 'undatedParts'
  | 'historyLine'
  | 'asOfNotice'
  | 'showRemaining'
  | 'showRemainingChecks'
  | 'periodSince'
  | 'periodSinceEnded'
  | 'entityEnded'
  | 'summaryMeta';
export function useStatementCopy() {
  const m = useMessage();
  return (key: Exclude<CopyName, PhraseName>) => m(message(`chronicleStatements.${key}`, {}));
}
const ENTITY_TYPES = ['person', 'place', 'organization', 'concept', 'group', 'occurrence'] as const;
export function useEntityTypeLabel() {
  const t = useStatementCopy();
  return (type: string) =>
    (ENTITY_TYPES as readonly string[]).includes(type) ? t(type as (typeof ENTITY_TYPES)[number]) : type;
}
export function useStatementPhrase() {
  const m = useMessage();
  return {
    count: (n: number) => m(message('chronicleStatements.count', { n })),
    fragments: (n: number) => m(message('chronicleStatements.fragmentCount', { n })),
    previousDay: (date: string) => m(message('chronicleStatements.previousDay', { date })),
    nextDay: (date: string) => m(message('chronicleStatements.nextDay', { date })),
    relatedStatements: (n: string) => m(message('chronicleStatements.relatedStatementsLink', { n })),
    nameBy: (name: string, who: string) => m(message('chronicleStatements.nameBy', { name, who })),
    pageRange: (from: string, to: string, total: string) =>
      m(message('chronicleStatements.pageRange', { from, to, total })),
    occurrencePageRange: (from: string, to: string, total: string) =>
      m(message('chronicleStatements.occurrencePageRange', { from, to, total })),
    times: (n: number) => m(message('chronicleStatements.times', { n })),
    statementTally: (n: number) => m(message('chronicleStatements.statementTally', { n })),
    occurrenceTally: (n: number) => m(message('chronicleStatements.occurrenceTally', { n })),
    partsGap: (n: number) => m(message('chronicleStatements.partsGap', { n })),
    partsDays: (days: string) => m(message('chronicleStatements.partsDays', { days })),
    containsParts: (n: number) => m(message('chronicleStatements.containsParts', { n })),
    periodUncertain: (period: string) => m(message('chronicleStatements.periodUncertain', { period })),
    undatedParts: (n: number) => m(message('chronicleStatements.undatedParts', { n })),
    historyLine: (value: string) => m(message('chronicleStatements.historyLine', { value })),
    asOfNotice: (date: string) => m(message('chronicleStatements.asOfNotice', { date })),
    showRemaining: (n: string) => m(message('chronicleStatements.showRemaining', { n })),
    periodSince: (date: string) => m(message('chronicleStatements.periodSince', { date })),
    periodSinceEnded: (date: string) => m(message('chronicleStatements.periodSinceEnded', { date })),
    entityEnded: (type: string) => m(message('chronicleStatements.entityEnded', { type })),
    summaryMeta: (time: string, n: string) => m(message('chronicleStatements.summaryMeta', { time, n })),
    showRemainingChecks: (kinds: string, n: string) =>
      m(message('chronicleStatements.showRemainingChecks', { kinds, n })),
  };
}
export function validityText(
  s: Pick<Statement, 'valid_from' | 'valid_to' | 'ended'>,
  t: ReturnType<typeof useStatementCopy>,
): string {
  const end = s.valid_to || (s.ended === 1 ? t('endedUndated') : null);
  return [s.valid_from, end].filter(Boolean).join(t('rangeJoin')) || t('unknown');
}
export interface Statement {
  id: number;
  fragment_id: number;
  subject_id: number;
  subject?: string;
  object_id?: number | null;
  object?: string | null;
  kind: string;
  attribute?: string | null;
  mention_count?: number;
  retellings?: Statement[];
  content: string;
  value?: string | null;
  excerpt?: string;
  holder_id?: number | null;
  holder?: string | null;
  occurrence_id?: number | null;
  occurrence_title?: string | null;
  said_at: string;
  valid_from?: string | null;
  valid_to?: string | null;
  ended?: number | null;
  rank: string;
  retracted_at?: string | null;
  retracted_reason?: string | null;
  created_at?: string;
  created_by?: string;
  hedged?: number;
  span?: { start: number | null; end: number | null };
  span_start?: number | null;
  span_end?: number | null;
}
export interface StatementReference {
  id: number;
  kind: string;
  from_id: number;
  to_id: number;
  from_href: string;
  to_href: string;
  from_content: string;
  to_content: string;
  from_said_at: string;
  to_said_at: string;
}
export interface FragmentView {
  draft?: {
    version: number;
    latest_version: number;
    versions: Array<{ version: number; fragment_id: number; committed_at: string }>;
  } | null;
  view: 'fragment';
  fragment: {
    id: number;
    raw_text: string;
    said_at: string | null;
    created_at: string;
    source_message_ids: string | null;
    is_self: number;
    is_hearsay: number;
    is_archival: number;
    is_ai_generated: number;
    statement_status: 'extracted' | 'nothing_to_record' | null;
    statement_note: string | null;
  };
  source: { documents: Array<{ id: number; title: string; url: string | null }> };
  statements: Statement[];
  references: StatementReference[];
}
export function readView<T extends { view: string }>(payload: unknown, view: T['view']): T | null {
  return payload && typeof payload === 'object' && 'view' in payload && payload.view === view ? (payload as T) : null;
}
export const entityHref = (id: number) => `/m/chronicle/entity/${id}`;
export const occurrenceHref = (id: number) => `/m/chronicle/occurrence/${id}`;
export const fragmentHref = (id: number, statement?: number) =>
  `/m/chronicle/fragment/${id}${statement ? `#statement-${statement}` : ''}`;
export function sourceUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : null;
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}
export function sourceParts(raw: string, statement?: Statement | null): [string, string, string] {
  const start = statement?.span?.start ?? statement?.span_start;
  const end = statement?.span?.end ?? statement?.span_end;
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start ||
    end > raw.length
  )
    return [raw, '', ''];
  return [raw.slice(0, start), raw.slice(start, end), raw.slice(end)];
}
export function sourceSegments(
  raw: string,
  selected?: Statement | null,
  hovered?: Statement | null,
): { text: string; mark?: 'selected' | 'hovered' }[] {
  const range = (statement?: Statement | null) => {
    const [before, inside] = sourceParts(raw, statement);
    return inside ? ([before.length, before.length + inside.length] as const) : null;
  };
  const sel = range(selected);
  const hov = range(hovered);
  const within = (r: readonly [number, number] | null, at: number) => !!r && at >= r[0] && at < r[1];
  const cuts = [...new Set([0, raw.length, ...(sel ?? []), ...(hov ?? [])])].sort((a, b) => a - b);
  const segments: { text: string; mark?: 'selected' | 'hovered' }[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const at = cuts[i];
    const mark = within(hov, at) ? 'hovered' : within(sel, at) ? 'selected' : undefined;
    const text = raw.slice(at, cuts[i + 1]);
    const last = segments[segments.length - 1];
    if (last && last.mark === mark) last.text += text;
    else segments.push({ text, mark });
  }
  return segments;
}
export function SourceText({
  raw,
  statement,
  hovered,
}: {
  raw: string;
  statement?: Statement | null;
  hovered?: Statement | null;
}) {
  return (
    <p className="whitespace-pre-wrap break-words text-[16px] leading-[30px] text-text">
      {sourceSegments(raw, statement, hovered).map((part, i) =>
        part.mark ? (
          <mark
            key={i}
            data-mark={part.mark}
            className={`rounded-[3px] [box-decoration-break:clone] ${part.mark === 'hovered' ? 'bg-accent-soft' : 'bg-item-current'} text-text`}
          >
            {part.text}
          </mark>
        ) : (
          part.text
        ),
      )}
    </p>
  );
}
export function ReadShell({
  title,
  children,
  back,
  note,
  actions,
  header,
  count,
}: {
  title: string;
  children: ReactNode;
  back?: ReactNode;
  note?: ReactNode;
  actions?: ReactNode;
  header?: ReactNode;
  count?: ReactNode;
}) {
  const m = useMessage();
  return (
    <PageScaffold className="chronicle-statement-read">
      <PageHeader
        eyebrow={back ?? m(message('shell.nav.chronicle', {}))}
        title={title}
        count={count}
        note={note}
        actions={actions}
      >
        {header}
      </PageHeader>
      <PageBody className="flex flex-col gap-[20px] [&>*]:shrink-0 text-[13px] leading-[18px] text-text">
        {children}
      </PageBody>
    </PageScaffold>
  );
}
export function ReadStatus({ query }: { query: ChronicleQueryState }) {
  const t = useStatementCopy();
  const m = useMessage();
  if (query.error)
    return (
      <p role="alert" className="py-5 text-danger-text">
        {m((query.failure ?? productFailure('chronicle_read_failed', {})).message)}{' '}
        <TextLink intent="action" onClick={() => void query.refresh()}>
          {t('retry')}
        </TextLink>
      </p>
    );
  return <p className="py-5 text-text-muted">{query.loading ? t('loading') : t('empty')}</p>;
}
export function ReadSection({
  title,
  aside,
  count,
  className,
  children,
}: {
  title: string;
  aside?: ReactNode;
  count?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const heading = (
    <h2 className="flex items-baseline gap-[8px] text-h2 text-text">
      {title}
      {count !== undefined && count !== null ? (
        <span data-section-count className="text-[13px] font-normal leading-[18px] tabular-nums text-text-muted">
          {count}
        </span>
      ) : null}
    </h2>
  );
  return (
    <section className={`flex min-w-0 flex-col gap-[10px] ${className ?? ''}`}>
      {aside ? (
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          {heading}
          <span className="text-[12px] text-text-secondary">{aside}</span>
        </div>
      ) : (
        heading
      )}
      {children}
    </section>
  );
}

export function EmptyLine() {
  const t = useStatementCopy();
  return (
    <p data-empty-line className="py-[40px] text-center text-[15px] leading-[22px] text-text">
      {t('empty')}
    </p>
  );
}
const kindKeys = { fact: 'fact', happened: 'happenedKind', view: 'view', plan: 'plan' } as const;
export function StatementState({
  statement,
  references = [],
  className,
}: {
  statement: Statement;
  references?: StatementReference[];
  className?: string;
}) {
  const t = useStatementCopy();
  const rank = statement.rank === 'deprecated' ? 'deprecated' : statement.rank === 'preferred' ? 'preferred' : 'normal';
  return (
    <div className={`flex flex-col gap-1 ${className ?? ''}`}>
      <span className={statement.retracted_at ? 'text-danger-text' : 'text-text-muted'}>
        {t(statement.retracted_at ? 'withdrawn' : rank)}
      </span>
      {statement.retracted_reason && <span>{statement.retracted_reason}</span>}
      {statement.hedged ? <span>{t('hedged')}</span> : null}
      {references
        .filter((r) => r.from_id === statement.id || r.to_id === statement.id)
        .map((r) => {
          const outgoing = r.from_id === statement.id;
          const label = r.kind === 'corrects' ? 'corrects' : r.kind === 'retells' ? 'retells' : 'contradicts';
          return (
            <TextLink key={r.id} intent="inline" to={outgoing ? r.to_href : r.from_href} className="self-start">
              <span className="inline-flex gap-[6px]">
                <span>{t(label)}</span>{' '}
                <span className="font-mono text-[12px]">{outgoing ? r.to_said_at : r.from_said_at}</span>
              </span>
            </TextLink>
          );
        })}
    </div>
  );
}
export function NamedEntity({
  id,
  name,
  fallback,
  quiet = false,
}: {
  id?: number | null;
  name?: string | null;
  fallback: string;
  quiet?: boolean;
}) {
  const [params] = useSearchParams();
  const slice = params.get('as_of') ? `?${new URLSearchParams({ as_of: params.get('as_of')! })}` : '';
  return id && quiet ? (
    <Link to={`${entityHref(id)}${slice}`} className="text-text-muted hover:text-text hover:underline">
      {name || `#${id}`}
    </Link>
  ) : id ? (
    <TextLink intent="inline" to={`${entityHref(id)}${slice}`}>
      {name || `#${id}`}
    </TextLink>
  ) : (
    <span>{name || fallback}</span>
  );
}
export function StatementTable({
  statements,
  references,
  onSelect,
  onHover,
  selectedId,
  compact = false,
  variant = 'full',
}: {
  statements: Statement[];
  references?: StatementReference[];
  onSelect?: (s: Statement) => void;
  onHover?: (s: Statement | undefined) => void;
  selectedId?: number;
  compact?: boolean;
  variant?: 'full' | 'search';
}) {
  const t = useStatementCopy();
  return (
    <div className="statement-table rounded-[12px] border border-border bg-surface p-[4px]">
      {compact ? (
        <div className="statement-compact-header px-[12px] py-[8px] text-[12px] leading-[16px] text-text-muted">
          {(['kind', 'content', 'holder', 'valid', 'state', 'belongs'] as const).map((k) => (
            <span key={k}>{t(k)}</span>
          ))}
        </div>
      ) : (
        <div
          aria-hidden
          className={`statement-header statement-${variant}-grid border-b border-border-strong px-[12px] py-[8px] text-[12px] leading-4 text-text-muted`}
        >
          {variant === 'search'
            ? (['kind', 'content', 'holder', 'said', 'belongs'] as const).map((k) => <span key={k}>{t(k)}</span>)
            : (['kind', 'holder', 'content', 'valid', 'state', 'raw'] as const).map((k) => (
                <span key={k} className={k === 'holder' ? 'statement-header-spacer' : undefined}>
                  {k === 'holder' ? '' : t(k)}
                </span>
              ))}
        </div>
      )}
      {statements.length ? (
        statements.map((s) =>
          compact ? (
            <CompactStatementRow
              key={s.id}
              statement={s}
              references={references}
              onSelect={onSelect}
              onHover={onHover}
              selected={selectedId === s.id}
            />
          ) : variant === 'search' ? (
            <SearchStatementRow key={s.id} statement={s} references={references} selected={selectedId === s.id} />
          ) : (
            <FullStatementRow
              key={s.id}
              statement={s}
              references={references}
              onSelect={onSelect}
              selected={selectedId === s.id}
            />
          ),
        )
      ) : (
        <p className="p-4 text-text-muted">{t('empty')}</p>
      )}
    </div>
  );
}
function CompactStatementRow({
  statement: s,
  references,
  onSelect,
  onHover,
  selected,
}: {
  statement: Statement;
  references?: StatementReference[];
  onSelect?: (s: Statement) => void;
  onHover?: (s: Statement | undefined) => void;
  selected: boolean;
}) {
  const t = useStatementCopy();
  const [params] = useSearchParams();
  const slice = params.get('as_of') ? `?${new URLSearchParams({ as_of: params.get('as_of')! })}` : '';
  return (
    <article
      id={`statement-${s.id}`}
      className={`statement-compact-row flex flex-wrap gap-x-[8px] gap-y-[4px] rounded-sm px-[12px] py-[10px] text-[13px] leading-[18px] ${onSelect ? 'cursor-pointer' : ''} ${selected ? 'bg-item-current' : onHover ? 'hover:bg-hover' : ''}`}
      onClick={
        onSelect &&
        ((e) => {
          if ((e.target as Element).closest('a, button') || window.getSelection()?.toString()) return;
          onSelect(s);
        })
      }
      onMouseEnter={onHover && (() => onHover(s))}
      onMouseLeave={onHover && (() => onHover(undefined))}
      onFocus={onHover && (() => onHover(s))}
      onBlur={onHover && ((e) => !e.currentTarget.contains(e.relatedTarget) && onHover(undefined))}
    >
      <span className="text-text-secondary">{t(kindKeys[s.kind as keyof typeof kindKeys] ?? 'title')}</span>
      <div className="min-w-0 break-words">
        {onSelect ? (
          <button
            className={`text-left ${s.rank === 'deprecated' || s.retracted_at ? 'text-danger-text line-through' : ''}`}
            onClick={() => onSelect(s)}
          >
            {s.content}
          </button>
        ) : (
          <p>{s.content}</p>
        )}
        <p
          className={`mt-[2px] whitespace-pre-wrap text-[12px] leading-[18px] ${selected ? 'text-text-secondary' : 'text-text-muted'}`}
        >
          {s.excerpt || ''}
        </p>
        {!onSelect && (
          <>
            <TextLink intent="inline" to={fragmentHref(s.fragment_id, s.id)} className="mt-1 inline-block text-[12px]">
              {t('fragment')}
            </TextLink>
            <p className="mt-1 flex gap-[6px] text-[12px] text-text-muted">
              <span>{t('said')}</span>
              <span className="font-mono">{s.said_at || t('unknown')}</span>
            </p>
          </>
        )}
      </div>
      <div>
        <span className="statement-compact-label mr-[6px] text-[12px] text-text-muted">{t('holderFrom')}</span>
        <NamedEntity id={s.holder_id} name={s.holder} fallback={t('unknown')} />
      </div>
      <div className="tabular-nums">{validityText(s, t)}</div>
      <StatementState statement={s} references={references} />
      <div className={s.occurrence_id ? 'statement-compact-belongs' : 'statement-compact-belongs statement-no-belongs'}>
        {s.occurrence_id ? (
          <TextLink intent="inline" to={`${occurrenceHref(s.occurrence_id)}${slice}`}>
            {s.occurrence_title || `#${s.occurrence_id}`}
          </TextLink>
        ) : (
          <span className="text-text-muted">{t('unknown')}</span>
        )}
      </div>
    </article>
  );
}
function FullStatementRow({
  statement: s,
  references,
  onSelect,
  selected,
}: {
  statement: Statement;
  references?: StatementReference[];
  onSelect?: (s: Statement) => void;
  selected: boolean;
}) {
  const t = useStatementCopy();
  const [expanded, setExpanded] = useState(false);
  const [params] = useSearchParams();
  const slice = params.get('as_of') ? `?${new URLSearchParams({ as_of: params.get('as_of')! })}` : '';
  const valid = validityText(s, t);
  const struck = s.rank === 'deprecated' || s.retracted_at;
  const quietState =
    s.rank === 'normal' &&
    !s.retracted_at &&
    !s.retracted_reason &&
    !s.hedged &&
    !(references ?? []).some((r) => r.from_id === s.id || r.to_id === s.id);
  return (
    <article
      id={`statement-${s.id}`}
      className={`rounded-sm ${selected ? 'bg-item-current' : expanded ? 'bg-hover' : ''}`}
    >
      <div className="statement-row statement-full-grid flex flex-col gap-1 px-[12px] py-[8px] text-[13px] leading-[18px]">
        <span className="text-text-secondary">{t(kindKeys[s.kind as keyof typeof kindKeys] ?? 'title')}</span>
        <div className="statement-holder min-w-0 truncate text-[12px] leading-[16px] text-text-muted">
          <span className="statement-mobile-label mr-[4px]">{t('holderFrom')}</span>
          <NamedEntity quiet id={s.holder_id} name={s.holder} fallback={t('unknown')} />
        </div>
        <div className={`min-w-0 break-words ${struck ? 'text-danger-text line-through' : 'text-text'}`}>
          {onSelect ? (
            <button type="button" className="text-left" onClick={() => onSelect(s)}>
              {s.content}
            </button>
          ) : (
            <p>{s.content}</p>
          )}
        </div>
        <div
          className={`tabular-nums ${quietState ? '' : 'statement-valid-sep'} ${s.valid_from || s.valid_to || s.ended === 1 ? 'text-text' : 'text-text-muted'}`}
        >
          {valid}
        </div>
        <StatementState
          statement={s}
          references={references}
          className={quietState ? 'statement-state-quiet' : undefined}
        />
        <TextLink
          intent="action"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded(!expanded);
            onSelect?.(s);
          }}
        >
          {t(expanded ? 'collapse' : 'expand')}
        </TextLink>
      </div>
      {expanded && (
        <div className="statement-excerpt flex flex-col gap-[6px] px-[12px] pb-[12px] text-[13px] leading-[18px]">
          <p className="whitespace-pre-wrap break-words text-text-secondary">{s.excerpt || t('unknown')}</p>
          <div className="flex flex-wrap gap-x-[20px] gap-y-[4px] text-[12px] leading-[16px] text-text-muted">
            <span>
              {t('holder')} {s.holder || t('unknown')}
            </span>
            <span>
              {t('said')} {s.said_at || t('unknown')}
            </span>
            <span>
              {t('about')} <NamedEntity id={s.subject_id} name={s.subject} fallback={t('unknown')} />
              {s.object_id ? (
                <>
                  {' '}
                  <NamedEntity id={s.object_id} name={s.object} fallback={t('unknown')} />
                </>
              ) : null}
            </span>
            {s.occurrence_id ? (
              <span>
                {t('belongs')}{' '}
                <TextLink intent="inline" to={`${occurrenceHref(s.occurrence_id)}${slice}`}>
                  {s.occurrence_title || `#${s.occurrence_id}`}
                </TextLink>
              </span>
            ) : null}
          </div>
          <TextLink intent="plain" to={fragmentHref(s.fragment_id, s.id)} className="self-start">
            {t('fragment')}
          </TextLink>
        </div>
      )}
    </article>
  );
}
function SearchStatementRow({
  statement: s,
  references,
  selected,
}: {
  statement: Statement;
  references?: StatementReference[];
  selected: boolean;
}) {
  const t = useStatementCopy();
  const [expanded, setExpanded] = useState(false);
  const [params] = useSearchParams();
  const slice = params.get('as_of') ? `?${new URLSearchParams({ as_of: params.get('as_of')! })}` : '';
  const valid = validityText(s, t);
  return (
    <article
      id={`statement-${s.id}`}
      className={`border-t border-border first:border-t-0 ${selected ? 'bg-item-current' : ''}`}
    >
      <div className="statement-row flex flex-col gap-2 px-4 py-[10px] statement-search-grid">
        <span>{t(kindKeys[s.kind as keyof typeof kindKeys] ?? 'title')}</span>
        <div className="min-w-0 break-words">
          <p className={s.rank === 'deprecated' || s.retracted_at ? 'text-danger-text line-through' : ''}>
            {s.content}
          </p>
          <div className="mt-1 flex flex-wrap gap-x-3 text-[12px]">
            {(s.rank !== 'normal' || s.hedged || s.retracted_at) && (
              <StatementState statement={s} references={references} />
            )}
            <DisclosureToggle expanded={expanded} onToggle={() => setExpanded(!expanded)}>
              {t(expanded ? 'collapse' : 'expand')}
            </DisclosureToggle>
          </div>
        </div>
        <div>
          <span className="statement-mobile-label mr-2 text-[12px] text-text-muted">{t('holder')}</span>
          <NamedEntity id={s.holder_id} name={s.holder} fallback={t('unknown')} />
        </div>
        <div className="font-mono text-[12px]">
          <span className="statement-mobile-label mr-2 font-sans text-text-muted">{t('said')}</span>
          {s.said_at || t('unknown')}
        </div>
        <div>
          {s.occurrence_id ? (
            <TextLink intent="inline" to={`${occurrenceHref(s.occurrence_id)}${slice}`}>
              {s.occurrence_title || `#${s.occurrence_id}`}
            </TextLink>
          ) : (
            t('unfiled')
          )}
        </div>
      </div>
      {expanded && (
        <div className="statement-excerpt border-t border-border bg-inset px-4 py-[14px] text-[12px] leading-[18px]">
          <p className="whitespace-pre-wrap break-words">{s.excerpt || t('unknown')}</p>
          <div className="mt-2 flex flex-wrap gap-x-7 gap-y-2">
            <span>
              {t('about')} <NamedEntity id={s.subject_id} name={s.subject} fallback={t('unknown')} />
            </span>
            <span>
              {t('holder')} {s.holder || t('unknown')}
            </span>
            <span>
              {t('valid')} {valid}
            </span>
            <span>
              {t('said')} {s.said_at || t('unknown')}
            </span>
          </div>
          <TextLink intent="go" to={fragmentHref(s.fragment_id, s.id)} className="mt-2">
            {t('fragment')}
          </TextLink>
        </div>
      )}
    </article>
  );
}
