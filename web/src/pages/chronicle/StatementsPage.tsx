import { useSearchParams } from 'react-router-dom';
import { Search } from 'lucide-react';
import { TextLink } from '../../components/ui/TextLink';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../../components/ui/TabCount';
import { cn } from '../../lib/cn';
import { useRuntimeFormat } from '../../hooks/useRuntimeFormat';
import { useChronicleQuery } from '../../hooks/useChronicleQuery';
import { ReadShell, ReadStatus, StatementTable, readView, useStatementCopy, type Statement } from './statementRead';
import { EntityFilter, FilterDropdown } from './statementRead';

export const STATEMENT_FILTERS = [
  'q',
  'kind',
  'entity_id',
  'holder_id',
  'occurrence_id',
  'since',
  'until',
  'rank',
  'retracted',
  'offset',
] as const;
export function statementListParams(params: URLSearchParams): URLSearchParams {
  const result = new URLSearchParams({ limit: '50' });
  for (const key of STATEMENT_FILTERS) if (params.get(key)) result.set(key, params.get(key)!);
  return result;
}
export function changeStatementFilter(params: URLSearchParams, key: string, value: string): URLSearchParams {
  const next = new URLSearchParams(params);
  if (value) next.set(key, value);
  else next.delete(key);
  if (key !== 'offset') next.delete('offset');
  return next;
}
const KIND_TABS = ['all', 'fact', 'happened', 'view', 'plan'] as const;

function KindTab({
  kind,
  count,
  selected,
  onSelect,
}: {
  kind: (typeof KIND_TABS)[number];
  count: number | undefined;
  selected: boolean;
  onSelect: () => void;
}) {
  const t = useStatementCopy();
  const format = useRuntimeFormat();
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      className={cn(TAB_WITH_COUNT, tabClass(selected))}
      onClick={onSelect}
    >
      <span>{t(kind === 'happened' ? 'happenedKind' : kind)}</span>
      <TabCount>{typeof count === 'number' ? format.number(count) : undefined}</TabCount>
    </button>
  );
}
export default function StatementsPage() {
  const t = useStatementCopy();
  const [params, setParams] = useSearchParams();
  const query = useChronicleQuery(`/api/chronicle/statements?${statementListParams(params)}`, { identityBound: true });
  const data = readView<{
    view: 'statements';
    rows: Statement[];
    total: number;
    kind_counts?: Record<string, number>;
    offset: number;
    limit: number;
  }>(query.payload, 'statements');
  const set = (key: string, value: string) => setParams(changeStatementFilter(params, key, value));
  const rank = (['normal', 'preferred', 'deprecated'] as const).find((k) => k === params.get('rank')) || 'all';
  const kind = (KIND_TABS as readonly string[]).includes(params.get('kind') ?? '') ? params.get('kind')! : 'all';
  const header = (
    <div className="flex flex-col gap-[12px]">
      <div role="tablist" aria-label={t('kind')} className="flex flex-wrap gap-x-[16px] min-[900px]:gap-x-[24px]">
        {KIND_TABS.map((k) => (
          <KindTab
            key={k}
            kind={k}
            count={data?.kind_counts?.[k]}
            selected={kind === k}
            onSelect={() => set('kind', k === 'all' ? '' : k)}
          />
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-[8px]">
        <label className="inline-flex h-[32px] w-full items-center gap-[8px] rounded-sm border border-border-strong bg-surface px-[10px] text-text-muted focus-within:border-accent sm:w-[270px]">
          <Search className="size-[14px] shrink-0" aria-hidden />
          <input
            type="search"
            aria-label={t('searchHint')}
            placeholder={t('searchHint')}
            value={params.get('q') || ''}
            onChange={(e) => set('q', e.target.value)}
            className="w-full bg-transparent text-[13px] leading-[18px] text-text placeholder:text-text-placeholder focus:outline-none"
          />
        </label>
        <EntityFilter label={t('about')} value={params.get('entity_id') || ''} onChange={(v) => set('entity_id', v)} />
        <EntityFilter label={t('holder')} value={params.get('holder_id') || ''} onChange={(v) => set('holder_id', v)} />
        <EntityFilter
          label={t('belongs')}
          type="occurrence"
          value={params.get('occurrence_id') || ''}
          onChange={(v) => set('occurrence_id', v)}
        />
        <FilterDropdown
          label={t('said')}
          value={[params.get('since'), params.get('until')].filter(Boolean).join(t('rangeJoin')) || t('all')}
        >
          {() => (
            <>
              {(
                [
                  ['since', 'since'],
                  ['until', 'until'],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex w-full flex-col gap-1 sm:w-auto">
                  <span className="text-[12px] text-text-muted">{t(label)}</span>
                  <input
                    aria-label={t(label)}
                    className="min-w-0 rounded-sm border border-border bg-surface px-3 py-[7px]"
                    type="date"
                    value={params.get(key) || ''}
                    onChange={(e) => set(key, e.target.value)}
                  />
                </label>
              ))}
            </>
          )}
        </FilterDropdown>
        <FilterDropdown label={t('state')} value={t(rank)}>
          {(close) => (
            <>
              {(['all', 'normal', 'preferred', 'deprecated'] as const).map((k) => (
                <button
                  type="button"
                  key={k}
                  aria-pressed={(params.get('rank') || 'all') === k}
                  className="block w-full rounded px-2 py-2 text-left hover:bg-item-current"
                  onClick={() => {
                    set('rank', k === 'all' ? '' : k);
                    close();
                  }}
                >
                  {t(k)}
                </button>
              ))}
            </>
          )}
        </FilterDropdown>
        <label className="flex h-[32px] items-center gap-[8px] px-[6px] text-[13px] leading-[18px] text-text">
          <input
            type="checkbox"
            className="accent-accent"
            checked={params.get('retracted') === 'true'}
            onChange={(e) => set('retracted', e.target.checked ? 'true' : '')}
          />
          {t('includeWithdrawn')}
        </label>
      </div>
    </div>
  );
  return (
    <ReadShell title={t('title')} header={header}>
      {data && !query.error ? (
        <>
          <p className="text-right text-text-secondary">{t('newestFirst')}</p>
          <StatementTable statements={data.rows} />
          <nav className="flex justify-end gap-[16px]">
            <TextLink
              intent="action"
              disabled={!data.offset}
              onClick={() => set('offset', String(Math.max(0, data.offset - data.limit)))}
            >
              {t('previous')}
            </TextLink>
            <TextLink
              intent="action"
              disabled={data.offset + data.rows.length >= data.total}
              onClick={() => set('offset', String(data.offset + data.limit))}
            >
              {t('next')}
            </TextLink>
          </nav>
        </>
      ) : (
        <ReadStatus query={query} />
      )}
    </ReadShell>
  );
}
