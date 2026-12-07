import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { TextLink } from '../../components/ui/TextLink';
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Search } from 'lucide-react';

import { message } from '../../../../src/shared/i18n/messages';
import { useMessage } from '../../i18n';
import { PageBody, PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { isQueryTable, useChronicleQuery } from '../../hooks/useChronicleQuery';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { cn } from '../../lib/cn';
import {
  SOURCE_FLAGS,
  conversationDay,
  dayGroupLabel,
  formatClock,
  parseSourceFlags,
  sourceFlagLabel,
  text,
  type SourceFlag,
} from './fragmentLabels';

const PAGE_SIZE = 25;
const PREVIEW_LENGTH = 150;

type Row = Record<string, unknown>;

function SourceFilter({ flags, onToggle }: { flags: Set<SourceFlag>; onToggle: (flag: SourceFlag) => void }) {
  const m = useMessage();
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: MouseEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);
  const selected = SOURCE_FLAGS.filter((flag) => flags.has(flag));
  const value = selected.length
    ? selected.map((flag) => sourceFlagLabel(m, flag)).join(m(message('chronicleFragments.listSeparator', {})))
    : m(message('chronicleFragments.sourceAll', {}));
  return (
    <div ref={container} className="relative">
      <button
        type="button"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="inline-flex items-center gap-[6px] h-[32px] rounded-sm border border-border-strong bg-surface px-[10px] text-[13px] leading-[18px] hover:bg-hover"
      >
        <span className="text-[12px] leading-[16px] text-text-muted">
          {m(message('chronicleFragments.sourceFilter', {}))}
        </span>
        <span className="text-text">{value}</span>
        <ChevronDown className="size-[14px] text-text-muted" aria-hidden />
      </button>
      {open ? (
        <div className="absolute left-0 z-10 mt-1 flex min-w-[160px] flex-col rounded-lg border border-border-strong bg-surface py-1 sm:left-auto sm:right-0">
          {SOURCE_FLAGS.map((flag) => (
            <label
              key={flag}
              className="flex cursor-pointer items-center gap-2 px-[12px] py-[6px] text-[13px] leading-[18px] text-text hover:bg-hover"
            >
              <input
                type="checkbox"
                checked={flags.has(flag)}
                onChange={() => onToggle(flag)}
                className="accent-accent"
              />
              {sourceFlagLabel(m, flag)}
            </label>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const ROW_GRID =
  'grid grid-cols-[1fr_auto] items-start gap-x-[12px] gap-y-[6px] [grid-template-areas:"src_time""quote_quote""status_view"] min-[900px]:grid-cols-[190px_minmax(0,1fr)_200px_80px_72px] min-[900px]:items-center min-[900px]:gap-y-0 min-[900px]:[grid-template-areas:"src_quote_status_time_view"]';

function FragmentRow({ row }: { row: Row }) {
  const m = useMessage();
  const flags = parseSourceFlags(row.source_flags);
  const preview = text(row.text_preview);
  const status = row.statement_status == null ? null : String(row.statement_status);
  const ungrouped = Number(row.ungrouped_count) || 0;
  const waiting = (Number(row.open_requests) || 0) > 0;
  return (
    <div
      role="row"
      className={cn(
        ROW_GRID,
        'rounded-sm px-[12px] py-[10px] hover:bg-hover max-[899px]:mb-[8px] max-[899px]:border max-[899px]:border-border max-[899px]:bg-surface max-[899px]:p-[14px] max-[899px]:hover:bg-surface min-[900px]:min-h-[36px] min-[900px]:py-[8px]',
      )}
    >
      <div role="cell" className="flex min-w-0 flex-wrap gap-[6px] [grid-area:src] max-[899px]:gap-[8px]">
        {(flags.length ? flags : (['unmarked'] as const)).map((flag) => (
          <span
            key={flag}
            className="whitespace-nowrap text-[12px] leading-[16px] text-text-secondary max-[899px]:rounded-full max-[899px]:bg-tag max-[899px]:px-[10px] max-[899px]:py-[3px]"
          >
            {sourceFlagLabel(m, flag)}
          </span>
        ))}
      </div>
      <p
        role="cell"
        className="min-w-0 text-[13px] leading-[18px] text-text [grid-area:quote] min-[900px]:truncate max-[899px]:text-[14px] max-[899px]:leading-[22px]"
      >
        {m(
          message(
            preview.length >= PREVIEW_LENGTH ? 'chronicleFragments.quotedTruncated' : 'chronicleFragments.quoted',
            { text: preview },
          ),
        )}
      </p>
      <div
        role="cell"
        className={cn(
          'text-[13px] leading-[18px] [grid-area:status] min-[900px]:pl-[16px]',
          status === null ? 'text-accent-text' : 'text-text-secondary',
        )}
      >
        <p>
          {status === null
            ? m(message('chronicleFragments.compile.pending', {}))
            : status === 'nothing_to_record' || !Number(row.statement_count)
              ? m(message('chronicleFragments.compile.nothing', {}))
              : m(message('chronicleFragments.compile.extracted', { n: Number(row.statement_count) || 0 }))}
        </p>
        {ungrouped > 0 && (
          <p className="text-[12px] leading-[16px] text-text-muted">
            {m(message('chronicleFragments.compile.ungrouped', { n: ungrouped }))}
          </p>
        )}
        {waiting && (
          <p className="text-[12px] leading-[16px] text-accent-text">
            {m(message('chronicleFragments.compile.waiting', {}))}
          </p>
        )}
      </div>
      <div
        role="cell"
        className="text-right text-[12px] leading-[16px] tabular-nums text-text-secondary [grid-area:time] max-[899px]:text-text"
      >
        {formatClock(row.created_at)}
      </div>
      <div role="cell" className="text-right text-[13px] leading-[18px] [grid-area:view]">
        <TextLink intent="plain" to={`/m/chronicle/fragment/${encodeURIComponent(text(row.id))}`}>
          {m(message('chronicleFragments.view', {}))}
        </TextLink>
      </div>
    </div>
  );
}

export default function FragmentsPage() {
  const m = useMessage();
  const [flags, setFlags] = useState<Set<SourceFlag>>(new Set());
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const flagsKey = SOURCE_FLAGS.filter((flag) => flags.has(flag)).join(',');
  const query = useDebouncedValue(q).trim();
  useEffect(() => setPage(0), [flagsKey, query]);
  const params = new URLSearchParams();
  if (flagsKey) params.set('source-type', flagsKey);
  if (query) params.set('q', query);
  params.set('limit', String(PAGE_SIZE + 1));
  params.set('offset', String(page * PAGE_SIZE));
  const { payload, loading, error, failure, refresh } = useChronicleQuery(`/api/chronicle/fragments?${params}`, {
    identityBound: true,
  });
  const fetched = isQueryTable(payload) ? payload.rows : [];
  const hasNext = fetched.length > PAGE_SIZE;
  const rows = fetched.slice(0, PAGE_SIZE);
  const groups: Array<{ day: string; rows: Row[] }> = [];
  for (const row of rows) {
    const day = conversationDay(row.conversation_date);
    const last = groups.at(-1);
    if (last && last.day === day) last.rows.push(row);
    else groups.push({ day, rows: [row] });
  }

  function toggleFlag(flag: SourceFlag): void {
    setFlags((current) => {
      const next = new Set(current);
      if (next.has(flag)) next.delete(flag);
      else next.add(flag);
      return next;
    });
  }

  const head = 'font-normal';
  return (
    <PageScaffold>
      <PageHeader eyebrow={m(message('shell.nav.chronicle', {}))} title={m(message('chronicleFragments.title', {}))}>
        <div className="flex flex-wrap items-center gap-[8px]">
          <SourceFilter flags={flags} onToggle={toggleFlag} />
          <label className="inline-flex h-[32px] w-full items-center gap-[8px] rounded-sm border border-border-strong bg-surface px-[10px] text-[13px] leading-[18px] text-text-muted focus-within:border-accent max-md:order-first sm:w-[280px]">
            <Search className="size-[14px] shrink-0" aria-hidden />
            <input
              type="search"
              aria-label={m(message('chronicleFragments.searchAria', {}))}
              placeholder={m(message('chronicleFragments.searchPlaceholder', {}))}
              value={q}
              onChange={(event) => setQ(event.target.value)}
              className="w-full bg-transparent text-text placeholder:text-text-placeholder focus:outline-none"
            />
          </label>
        </div>
      </PageHeader>
      <PageBody className="flex flex-col gap-[12px] [&>*]:shrink-0">
        {loading && !rows.length ? (
          <p className="py-10 text-body text-text-muted">{m(message('chronicleFragments.loading', {}))}</p>
        ) : error ? (
          <p className="py-10 text-body text-danger-text">
            {m((failure ?? productFailure('chronicle_read_failed', {})).message)}{' '}
            <TextLink intent="action" onClick={() => void refresh()}>
              {m(message('chronicleFragments.retry', {}))}
            </TextLink>
          </p>
        ) : !rows.length ? (
          <p className="py-10 text-body text-text-muted">{m(message('chronicleFragments.empty', {}))}</p>
        ) : (
          <section
            role="table"
            aria-label={m(message('chronicleFragments.title', {}))}
            className="rounded-[12px] border border-border bg-surface p-[4px] max-[899px]:border-0 max-[899px]:bg-transparent max-[899px]:p-0"
            data-fragment-table
          >
            <div
              role="row"
              className="hidden h-[32px] grid-cols-[190px_minmax(0,1fr)_200px_80px_72px] items-center gap-x-[12px] px-[12px] text-[12px] leading-[16px] text-text-muted min-[900px]:grid"
            >
              <span role="columnheader" className={head}>
                {m(message('chronicleFragments.column.source', {}))}
              </span>
              <span role="columnheader" className={head}>
                {m(message('chronicleFragments.column.preview', {}))}
              </span>
              <span role="columnheader" className={cn(head, 'pl-[16px]')}>
                {m(message('chronicleFragments.column.processed', {}))}
              </span>
              <span role="columnheader" className={cn(head, 'text-right')}>
                {m(message('chronicleFragments.column.recordedAt', {}))}
              </span>
              <span role="columnheader" className={cn(head, 'text-right')}>
                {m(message('chronicleFragments.column.detail', {}))}
              </span>
            </div>
            {groups.map((group, index) => (
              <div role="rowgroup" key={`${group.day}-${index}`}>
                <div role="row">
                  <div
                    role="rowheader"
                    className="flex h-[32px] items-center rounded-sm bg-canvas shadow-[inset_0_0_0_1px_var(--inset-border)] dark:bg-inset px-[12px] text-[13px] font-semibold leading-[18px] text-text-secondary max-[899px]:mt-[4px] max-[899px]:bg-transparent max-[899px]:px-0"
                  >
                    {dayGroupLabel(m, group.day)}
                  </div>
                </div>
                {group.rows.map((row, rowIndex) => (
                  <FragmentRow key={text(row.id) || rowIndex} row={row} />
                ))}
              </div>
            ))}
          </section>
        )}
        {rows.length > 0 && !error ? (
          <div className="flex flex-wrap items-baseline justify-between gap-3 text-[12px] leading-[16px]">
            <span className="text-text-muted">
              {m(
                message('chronicleFragments.pageRange', {
                  page: page + 1,
                  from: page * PAGE_SIZE + 1,
                  to: page * PAGE_SIZE + rows.length,
                }),
              )}
            </span>
            <span className="flex gap-[16px]">
              {page > 0 ? (
                <TextLink intent="action" onClick={() => setPage(page - 1)}>
                  {m(message('chronicleFragments.previousPage', {}))}
                </TextLink>
              ) : null}
              {hasNext ? (
                <TextLink intent="action" onClick={() => setPage(page + 1)}>
                  {m(message('chronicleFragments.nextPage', {}))}
                </TextLink>
              ) : null}
            </span>
          </div>
        ) : null}
      </PageBody>
    </PageScaffold>
  );
}
