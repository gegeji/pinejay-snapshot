import { httpError, nmemFailure } from '../../lib/apiError';
import { ROW_HOVER, STRETCHED_LINK, TextLink } from '../../components/ui/TextLink';
import type { ProductFailure } from '../../../../src/shared/i18n/product-errors';
import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useFetchJson } from '../../hooks/useFetchJson';
import { useLocale, useMessage } from '../../i18n';
import { apiFetch } from '../../lib/apiFetch';
import { formatLocalDate, parseRuntimeTimestamp } from '../../lib/format';
import { message } from '../../../../src/shared/i18n/messages';
import type { MemoryView, NmemEnvelope } from './types';
import { Button } from '../../components/ui/Button';
import { Notice } from '../../components/ui/Notice';
import { FilterSelect } from '../../components/ui/FilterSelect';
import { PageBody, PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { Panel } from '../../components/ui/Panel';
import { StatusDot } from '../../components/ui/StatusDot';
import { SearchField } from '../../components/ui/TextField';
import { TabCount, TAB_WITH_COUNT, tabClass } from '../../components/ui/TabCount';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { cn } from '../../lib/cn';

type LibraryType = '' | 'procedure' | 'decision' | 'background' | 'learning';
type Space = { id?: string; key?: string; name?: string };
const LIMIT = 50;
const isBackground = (row: MemoryView) => row.unitType === 'context' || row.unitType === 'fact';

const COLUMNS = 'flex items-center gap-[16px] px-[12px]';
const shortDate = (value: string | null): string => {
  const parsed = value ? parseRuntimeTimestamp(value) : null;
  if (!parsed) return value ?? '—';
  const date = new Date(parsed);
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

function memoryHref(row: MemoryView): string {
  return `/memory/memories/${encodeURIComponent(row.id)}?${new URLSearchParams({ state: row.state, ...(row.spaceId ? { spaceId: row.spaceId } : {}) })}`;
}

function typeText(row: MemoryView, m: ReturnType<typeof useMessage>): string {
  if (row.unitType === 'fact' || row.unitType === 'context') return m(message('memoryLibrary.background', {}));
  if (row.unitType === 'procedure' || row.unitType === 'decision' || row.unitType === 'learning')
    return m(message(`memoryDetail.type.${row.unitType}`, {}));
  return row.unitType || m(message('memoryDetail.unclassified', {}));
}

function StateDot({ state, m }: { state: string; m: ReturnType<typeof useMessage> }) {
  const known = state === 'active' || state === 'superseded' || state === 'archived';
  return (
    <StatusDot tone={state === 'active' ? 'positive' : 'idle'}>
      {known ? m(message(`memoryDetail.state.${state}`, {})) : state}
    </StatusDot>
  );
}

function Rows({
  rows,
  m,
  search,
  narrow,
}: {
  rows: MemoryView[];
  m: ReturnType<typeof useMessage>;
  search: boolean;
  narrow: boolean;
}) {
  if (!rows.length)
    return (
      <p className="px-[12px] py-[24px] text-row text-text-muted">
        {m(message(search ? 'memoryLibrary.searchEmpty' : 'memoryLibrary.empty', {}))}
      </p>
    );
  const title = (row: MemoryView) => row.title || m(message('memoryDetail.untitled', {}));
  const space = (row: MemoryView) => row.spaceId ?? m(message('memoryLibrary.defaultSpace', {}));
  if (narrow)
    return (
      <div className="flex flex-col">
        {rows.map((row) => (
          <article key={row.id} className={cn('flex flex-col gap-[2px] rounded-sm px-[12px] py-[10px]', ROW_HOVER)}>
            <TextLink intent="row" to={memoryHref(row)} className={cn('text-row', STRETCHED_LINK)}>
              {title(row)}
            </TextLink>
            <span className="text-meta text-text-secondary">
              {m(
                message('memoryLibrary.rowMeta', {
                  type: typeText(row, m),
                  space: space(row),
                  date: shortDate(row.createdAt),
                }),
              )}
            </span>
          </article>
        ))}
      </div>
    );
  return (
    <div className="min-w-[860px]">
      <div className={cn(COLUMNS, 'py-[8px] text-meta text-text-muted')}>
        <span className="w-[88px] shrink-0">{m(message('memoryLibrary.status', {}))}</span>
        <span className="min-w-0 grow">{m(message('memoryLibrary.titleColumn', {}))}</span>
        <span className="w-[104px] shrink-0">{m(message('memoryLibrary.type', {}))}</span>
        <span className="w-[128px] shrink-0">{m(message('memoryLibrary.space', {}))}</span>
        <span className="w-[56px] shrink-0 text-right">{m(message('memoryLibrary.importance', {}))}</span>
        <span className="w-[120px] shrink-0">{m(message('memoryLibrary.author', {}))}</span>
        <span className="w-[96px] shrink-0 text-right">{m(message('memoryLibrary.createdAt', {}))}</span>
      </div>
      {rows.map((row) => (
        <article key={row.id} className={cn(COLUMNS, 'rounded-sm py-[10px] text-row', ROW_HOVER)}>
          <span className="w-[88px] shrink-0">
            <StateDot state={row.state} m={m} />
          </span>
          <TextLink intent="row" to={memoryHref(row)} className={cn('min-w-0 grow truncate', STRETCHED_LINK)}>
            {title(row)}
          </TextLink>
          <span className="w-[104px] shrink-0 text-text-secondary">{typeText(row, m)}</span>
          <span className="w-[128px] shrink-0 truncate text-text-secondary">{space(row)}</span>
          <span className="w-[56px] shrink-0 text-right tabular-nums">{row.importance ?? '—'}</span>
          <span className="w-[120px] shrink-0 truncate text-text-secondary">{row.source ?? '—'}</span>
          <span className="w-[96px] shrink-0 text-right tabular-nums text-text-muted">{shortDate(row.createdAt)}</span>
        </article>
      ))}
    </div>
  );
}

export default function MemoryLibraryPage() {
  const m = useMessage(),
    locale = useLocale(),
    narrow = useNarrowScreen();
  const [filters, setFilters] = useState({ state: 'active', unitType: '' as LibraryType, spaceId: '' });
  const [cursor, setCursor] = useState<string | null>(null),
    [query, setQuery] = useState(''),
    [searching, setSearching] = useState(false),
    [search, setSearch] = useState<NmemEnvelope<MemoryView[]> | null>(null),
    [searchError, setSearchError] = useState<ProductFailure | null>(null);
  const [backgroundRows, setBackgroundRows] = useState<MemoryView[]>([]);
  const [backgroundOffset, setBackgroundOffset] = useState(0);
  const [pageOffset, setPageOffset] = useState(0);
  const sequence = useRef(0),
    abort = useRef<AbortController | null>(null);
  const apiType = filters.unitType === 'background' ? '' : filters.unitType;
  const url = useMemo(() => {
    const p = new URLSearchParams({ limit: String(LIMIT) });
    if (filters.state) p.set('state', filters.state);
    if (filters.spaceId) p.set('spaceId', filters.spaceId);
    if (apiType) p.set('unitType', apiType);
    if (cursor) p.set('cursor', cursor);
    return `/api/nmem/memories?${p}`;
  }, [filters.state, filters.spaceId, apiType, cursor]);
  const list = useFetchJson<NmemEnvelope<MemoryView[]>>(url, { reset: true });
  const spaces = useFetchJson<NmemEnvelope<{ spaces?: Space[] }>>('/api/nmem/spaces', { reset: true });
  const countUrl = (type: string) => {
    const p = new URLSearchParams({ limit: '1', unitType: type });
    if (filters.state) p.set('state', filters.state);
    if (filters.spaceId) p.set('spaceId', filters.spaceId);
    return `/api/nmem/memories?${p}`;
  };
  const counts = [
    useFetchJson<NmemEnvelope<MemoryView[]>>(countUrl(''), { reset: true }),
    useFetchJson<NmemEnvelope<MemoryView[]>>(countUrl('procedure'), { reset: true }),
    useFetchJson<NmemEnvelope<MemoryView[]>>(countUrl('decision'), { reset: true }),
    useFetchJson<NmemEnvelope<MemoryView[]>>(countUrl('context'), { reset: true }),
    useFetchJson<NmemEnvelope<MemoryView[]>>(countUrl('fact'), { reset: true }),
    useFetchJson<NmemEnvelope<MemoryView[]>>(countUrl('learning'), { reset: true }),
  ];
  const currentPage = list.dataUrl === url ? list.data : null;
  const active = search ?? currentPage;
  const rows = useMemo(() => {
    const all = active?.data ?? [];
    if (filters.unitType !== 'background') return all;
    return search ? all.filter(isBackground) : backgroundRows.slice(backgroundOffset, backgroundOffset + LIMIT);
  }, [active, filters.unitType, search, backgroundRows, backgroundOffset]);
  useEffect(() => {
    if (!search && filters.unitType === 'background' && currentPage?.ok && currentPage.data) {
      const seen = new Set(backgroundRows.map((row) => row.id));
      const additions = currentPage.data.filter((row) => {
        if (!isBackground(row) || seen.has(row.id)) return false;
        seen.add(row.id);
        return true;
      });
      const buffered = backgroundRows.length + additions.length;
      if (additions.length) setBackgroundRows([...backgroundRows, ...additions]);
      if (buffered < backgroundOffset + LIMIT && currentPage.page?.hasMore && currentPage.page.nextCursor !== cursor)
        setCursor(currentPage.page.nextCursor);
    }
  }, [search, filters.unitType, currentPage, backgroundRows, backgroundOffset, cursor]);
  useEffect(() => () => abort.current?.abort(), []);
  const reset = (next: Partial<typeof filters>) => {
    sequence.current += 1;
    abort.current?.abort();
    setSearch(null);
    setSearchError(null);
    setSearching(false);
    setCursor(null);
    setBackgroundRows([]);
    setBackgroundOffset(0);
    setPageOffset(0);
    setFilters((old) => ({ ...old, ...next }));
  };
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!query.trim()) {
      sequence.current += 1;
      abort.current?.abort();
      setSearch(null);
      setSearching(false);
      return;
    }
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    const current = ++sequence.current;
    setSearching(true);
    setSearchError(null);
    try {
      const response = await apiFetch('/api/nmem/memories/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: query.trim(),
          limit: LIMIT,
          mode: 'deep',
          spaceId: filters.spaceId || null,
          unitType: apiType || null,
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw await httpError(response);
      const payload = (await response.json()) as NmemEnvelope<MemoryView[]>;
      if (current !== sequence.current) return;
      let data = filters.state ? (payload.data ?? []).filter((row) => row.state === filters.state) : payload.data;
      if (filters.unitType === 'background') data = data?.filter(isBackground);
      else if (filters.unitType) data = data?.filter((row) => row.unitType === filters.unitType);
      setSearch({ ...payload, data });
    } catch (error) {
      if ((error as { name?: string }).name !== 'AbortError' && current === sequence.current)
        setSearchError(nmemFailure(error));
    } finally {
      if (current === sequence.current) setSearching(false);
    }
  }
  const count = (index: number, type: string) =>
    counts[index].dataUrl === countUrl(type) && counts[index].data?.ok && !counts[index].error
      ? (counts[index].data?.page?.total ?? null)
      : null;
  const contextTotal = count(3, 'context'),
    factTotal = count(4, 'fact');
  const values: Record<LibraryType, number | null> = {
    '': count(0, ''),
    procedure: count(1, 'procedure'),
    decision: count(2, 'decision'),
    learning: count(5, 'learning'),
    background: contextTotal !== null && factTotal !== null ? contextTotal + factTotal : null,
  };
  const tabs: Array<[LibraryType, string]> = [
    ['', m(message('memoryLibrary.all', {}))],
    ['procedure', m(message('memoryDetail.type.procedure', {}))],
    ['decision', m(message('memoryDetail.type.decision', {}))],
    ['background', m(message('memoryLibrary.background', {}))],
    ['learning', m(message('memoryDetail.type.learning', {}))],
  ];
  const total = filters.unitType === 'background' ? values.background : active?.page?.total;
  const remaining =
    total == null
      ? null
      : Math.max(0, total - (filters.unitType === 'background' ? backgroundOffset : pageOffset) - rows.length);
  const stateOptions = (['active', 'superseded', 'archived'] as const).map((value) => ({
    value,
    label: m(message(`memoryDetail.state.${value}`, {})),
  }));
  const spaceOptions = [
    { value: '', label: m(message('memoryLibrary.allSpaces', {})) },
    ...(spaces.data?.data?.spaces ?? []).flatMap((space) => {
      const id = space.id ?? space.key ?? '';
      return id ? [{ value: id, label: space.name ?? space.key ?? id }] : [];
    }),
  ];
  const clearSearch = () => {
    sequence.current += 1;
    abort.current?.abort();
    setSearch(null);
    setSearching(false);
    setSearchError(null);
    setQuery('');
  };
  const searchBox = (
    <>
      <SearchField
        value={query}
        onChange={(e) => {
          sequence.current += 1;
          abort.current?.abort();
          setSearching(false);
          setSearch(null);
          setSearchError(null);
          setQuery(e.target.value);
        }}
        placeholder={m(message('memoryLibrary.searchPlaceholder', {}))}
        aria-label={m(message('memoryLibrary.searchPlaceholder', {}))}
        wrapperClassName="min-w-0 flex-1 md:w-[360px] md:flex-none"
      />
      <Button type="submit" variant="primary" disabled={searching}>
        {m(message(searching ? 'memoryLibrary.searching' : 'memoryLibrary.search', {}))}
      </Button>
      {search ? (
        <button
          type="button"
          onClick={clearSearch}
          className="whitespace-nowrap text-row text-link hover:underline hover:decoration-1 hover:underline-offset-[3px]"
        >
          {m(message('memoryLibrary.returnToList', {}))}
        </button>
      ) : null}
    </>
  );
  return (
    <PageScaffold className="h-full">
      <PageHeader
        eyebrow={m(message('shell.nav.other', {}))}
        title={m(message('memoryLibrary.title', {}))}
        note={
          <span className="flex flex-wrap items-baseline gap-x-[16px] gap-y-[2px]">
            <span className="text-text-secondary">{m(message('memoryLibrary.readOnly', {}))}</span>
            <TextLink intent="external" href="https://app.nowledge.ai" className="text-row">
              {m(message('memoryLibrary.openInApp', {}))}
            </TextLink>
          </span>
        }
        actions={
          narrow ? undefined : (
            <form onSubmit={submit} className="flex items-center gap-[8px] pt-[12px]">
              {searchBox}
            </form>
          )
        }
      >
        <div className="flex flex-col gap-[12px]">
          {narrow ? (
            <form onSubmit={submit} className="flex items-center gap-[8px]">
              {searchBox}
            </form>
          ) : null}
          <div className="flex flex-col gap-[12px] md:flex-row md:items-end md:justify-between">
            <div className="flex max-w-full gap-[24px] overflow-x-auto">
              {tabs.map(([type, label]) => (
                <button
                  key={type}
                  type="button"
                  aria-pressed={filters.unitType === type}
                  onClick={() => reset({ unitType: type })}
                  className={cn(tabClass(filters.unitType === type), TAB_WITH_COUNT)}
                >
                  {label}{' '}
                  {search ? (
                    <span className="ml-[4px] text-meta text-text-muted">
                      {m(message('memoryLibrary.searchScope', {}))}
                    </span>
                  ) : (
                    <TabCount>
                      {values[type] != null ? new Intl.NumberFormat(locale).format(values[type]) : null}
                    </TabCount>
                  )}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap gap-[8px] md:pb-[2px]">
              <FilterSelect
                label={m(message('memoryLibrary.state', {}))}
                value={filters.state}
                options={stateOptions}
                onChange={(state) => reset({ state })}
              />
              <FilterSelect
                label={m(message('memoryLibrary.space', {}))}
                value={filters.spaceId}
                options={spaceOptions}
                onChange={(spaceId) => reset({ spaceId })}
                className="max-w-full"
              />
            </div>
          </div>
        </div>
      </PageHeader>
      <PageBody className="flex flex-col gap-[16px] [&>*]:shrink-0">
        {list.error || searchError ? (
          <p className="text-row text-danger-text">{m((searchError ?? nmemFailure(list.error)).message)}</p>
        ) : null}
        {active && !active.ok ? (
          <p className="text-row text-danger-text">{m(nmemFailure(active.error).message)}</p>
        ) : null}
        {active?.page?.truncated ? (
          <Notice tone="warn">{m(message('memoryLibrary.searchTruncated', {}))}</Notice>
        ) : null}
        {list.loading && !active ? (
          <p className="py-[24px] text-row text-text-muted">{m(message('memoryLibrary.loading', {}))}</p>
        ) : active?.ok ? (
          <Panel data-memory-library-table className="flex flex-col p-[4px]">
            <div className="overflow-x-auto">
              <Rows rows={rows} m={m} search={!!search} narrow={narrow} />
            </div>
            {!search &&
            (filters.unitType === 'background'
              ? backgroundRows.length > backgroundOffset + LIMIT || active?.page?.hasMore
              : active?.page?.hasMore) ? (
              <button
                type="button"
                disabled={list.loading}
                onClick={() => {
                  if (filters.unitType === 'background') setBackgroundOffset((value) => value + LIMIT);
                  else {
                    setPageOffset((value) => value + rows.length);
                    setCursor(active?.page?.nextCursor ?? null);
                  }
                }}
                className="flex w-full justify-center rounded-sm px-[12px] pb-[8px] pt-[10px] text-row text-link hover:underline hover:decoration-1 hover:underline-offset-[3px]"
              >
                {remaining == null
                  ? m(message('memoryLibrary.moreUnknown', {}))
                  : m(message('memoryLibrary.more', { n: remaining }))}
              </button>
            ) : null}
          </Panel>
        ) : null}
      </PageBody>
    </PageScaffold>
  );
}
