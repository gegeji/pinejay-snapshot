import { useSearchParams } from 'react-router-dom';
import { PageBody, PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { ROW_HOVER, STRETCHED_LINK, TextLink } from '../../components/ui/TextLink';
import { TabCount, tabClass } from '../../components/ui/TabCount';
import { isMultiSection, useChronicleQuery } from '../../hooks/useChronicleQuery';
import { SearchField } from '../../components/ui/TextField';
import { message } from '../../../../src/shared/i18n/messages';
import { useLocale, useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { formatCount } from './auditShared';
import { CARD, Pager } from './entityProfileTables';
import { ReadStatus, entityHref, occurrenceHref, useEntityTypeLabel, useStatementCopy } from './statementRead';
import './statementRead.css';

const PAGE = 50;
const TYPES = ['all', 'person', 'place', 'organization', 'concept', 'occurrence'] as const;
const HEAD = 'text-[12px] leading-[16px] text-text-muted';

function aliasList(raw: unknown, own: string): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string' && x !== own);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return raw === own ? [] : [raw];
}

export default function EntityListPage() {
  const t = useStatementCopy();
  const typeLabel = useEntityTypeLabel();
  const locale = useLocale();
  const m = useMessage();
  const [params, setParams] = useSearchParams();
  const q = params.get('q') || '';
  const type = params.get('type') || '';
  const offset = Math.max(0, Number(params.get('offset')) || 0);
  const query = useChronicleQuery(
    `/api/chronicle/entities?${new URLSearchParams({ q, type, limit: String(PAGE), offset: String(offset), with_counts: '1', with_checks: '1', include_occurrences: '1' })}`,
    { identityBound: true },
  );
  const result = isMultiSection(query.payload) && !query.error ? query.payload : null;
  const section = (heading: string) => result?.sections.find((s) => s.heading === heading)?.table.rows ?? [];
  const rows = section('Entities');
  const page = section('Entity page')[0];
  const typeCounts = new Map(section('Entity types').map((row) => [String(row.type), Number(row.count) || 0]));
  const total = Number(page?.total ?? rows.length);
  const n = (v: number) => formatCount(v, locale);
  const set = (key: string, value: string) => {
    const p = new URLSearchParams(params);
    if (value) p.set(key, value);
    else p.delete(key);
    if (key !== 'offset') p.delete('offset');
    setParams(p);
  };
  return (
    <PageScaffold className="chronicle-statement-read">
      <PageHeader
        eyebrow={m(message('shell.nav.chronicle', {}))}
        title={t('entity')}
        actions={
          <SearchField
            aria-label={t('search')}
            placeholder={t('searchNames')}
            value={q}
            onChange={(e) => set('q', e.target.value)}
            wrapperClassName="w-full md:w-[320px] md:shrink-0"
          />
        }
        stackActions
      >
        <div role="tablist" aria-label={t('entityType')} className="-mb-[8px] flex gap-[20px] overflow-x-auto">
          {TYPES.map((key) => {
            const active = (key === 'all' ? '' : key) === type;
            const count = result ? (typeCounts.get(key) ?? 0) : undefined;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => set('type', key === 'all' ? '' : key)}
                className={tabClass(active)}
              >
                <span>{t(key)}</span>
                {count !== undefined && <TabCount>{n(count)}</TabCount>}
              </button>
            );
          })}
        </div>
      </PageHeader>
      <PageBody className="flex flex-col gap-[16px] [&>*]:shrink-0 text-[13px] leading-[18px] text-text">
        {result ? (
          <>
            <div data-entity-table className={cn(CARD, 'p-[4px]')}>
              <div className={cn(HEAD, 'hidden items-center gap-4 px-3 py-2 md:flex')}>
                <span className="min-w-0 flex-1">{t('name')}</span>
                <span className="w-16 shrink-0">{t('kind')}</span>
                <span className="w-20 shrink-0 text-right">{t('statementCount')}</span>
                <span className="w-20 shrink-0 text-right">{t('occurrenceCount')}</span>
                <span className="w-20 shrink-0 text-right">{t('pendingToCheck')}</span>
                <span className="w-[110px] shrink-0 text-right">{t('firstRecorded')}</span>
                <span className="w-[110px] shrink-0 text-right">{t('latest')}</span>
              </div>
              {rows.map((e) => {
                const name = String(e.display_name);
                const aliases = aliasList(e.aliases, name);
                const kind = String(e.type);
                const pending = Number(e.pending_check_count) || 0;
                return (
                  <div
                    key={String(e.id)}
                    className={cn(
                      'flex flex-col gap-1 rounded-sm px-3 py-2 md:flex-row md:items-center md:gap-4',
                      ROW_HOVER,
                    )}
                  >
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 md:flex-1">
                      <TextLink
                        intent="row"
                        to={kind === 'occurrence' ? occurrenceHref(Number(e.id)) : entityHref(Number(e.id))}
                        className={STRETCHED_LINK}
                      >
                        {name}
                      </TextLink>
                      {aliases.length > 0 && (
                        <span className="text-[12px] leading-[16px] text-text-muted">
                          {aliases.join(t('listJoin'))}
                        </span>
                      )}
                    </span>
                    <span className="hidden w-16 shrink-0 text-text-secondary md:block">{typeLabel(kind)}</span>
                    <span className="flex flex-wrap gap-x-3 gap-y-0.5 md:contents">
                      <span className="flex gap-[6px] whitespace-nowrap font-mono text-[12px] leading-4 text-text-secondary md:w-20 md:shrink-0 md:justify-end">
                        <span className="font-sans text-text-muted md:hidden">{t('statementCount')}</span>
                        {n(Number(e.statement_count) || 0)}
                      </span>
                      <span
                        className={cn(
                          'gap-[6px] whitespace-nowrap font-mono text-[12px] leading-4 text-text-secondary md:w-20 md:shrink-0 md:justify-end',
                          kind === 'occurrence' ? 'hidden md:block' : 'flex',
                        )}
                      >
                        {kind !== 'occurrence' && (
                          <>
                            <span className="font-sans text-text-muted md:hidden">{t('occurrenceCount')}</span>
                            {n(Number(e.occurrence_count) || 0)}
                          </>
                        )}
                      </span>
                      <span
                        className={cn(
                          'gap-[6px] whitespace-nowrap font-mono text-[12px] leading-4 text-text-secondary md:flex md:w-20 md:shrink-0 md:justify-end',
                          pending > 0 ? 'flex' : 'hidden',
                        )}
                      >
                        {pending > 0 && (
                          <>
                            <span className="font-sans text-text-muted md:hidden">{t('pendingToCheck')}</span>
                            {n(pending)}
                          </>
                        )}
                      </span>
                      <span
                        className={cn(
                          'hidden whitespace-nowrap font-mono text-[12px] leading-4 md:block md:w-[110px] md:shrink-0 md:text-right',
                          e.first_said_at ? 'text-text-secondary' : 'text-text-muted',
                        )}
                      >
                        {e.first_said_at ? String(e.first_said_at).slice(0, 10) : '—'}
                      </span>
                      <span
                        className={cn(
                          'whitespace-nowrap font-mono text-[12px] leading-4 md:w-[110px] md:shrink-0 md:text-right',
                          e.last_said_at ? 'text-text-secondary' : 'text-text-muted',
                        )}
                      >
                        {e.last_said_at ? String(e.last_said_at).slice(0, 10) : '—'}
                      </span>
                    </span>
                  </div>
                );
              })}
              {!rows.length && <p className="p-4 text-text-muted">{t('empty')}</p>}
            </div>
            <Pager
              offset={offset}
              shown={rows.length}
              total={total}
              pageSize={PAGE}
              onPage={(next) => set('offset', String(next))}
              className="px-0 md:px-0"
            />
          </>
        ) : (
          <ReadStatus query={query} />
        )}
      </PageBody>
    </PageScaffold>
  );
}
