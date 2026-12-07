import { useSearchParams } from 'react-router-dom';
import { ROW_HOVER, STRETCHED_LINK, TextLink } from '../../components/ui/TextLink';
import { Fragment } from 'react';
import { CalendarDays } from 'lucide-react';
import { EntityFilter } from './statementRead';
import { PeriodYearBlocks, periodYears } from './periodChart';
import { useChronicleQuery } from '../../hooks/useChronicleQuery';
import {
  ReadShell,
  ReadStatus,
  ReadSection,
  StatementTable,
  NamedEntity,
  occurrenceHref,
  fragmentHref,
  readView,
  useStatementCopy,
  type Statement,
} from './statementRead';
import { Notice } from '../../components/ui/Notice';
interface TimelineView {
  view: 'timeline';
  range: { from: string | null; to: string | null };
  occurrences: Array<{
    id: number;
    title: string;
    date: string;
    statements: number;
    parts: number;
    people?: Array<{ id: number; name: string }>;
    place?: { id: number | null; name: string } | null;
    tellings?: number;
  }>;
  periods: Statement[];
  unfiled: Statement[];
  truncated: boolean;
}
export { periodYears, type YearSegment } from './periodChart';
export default function TimelinePage() {
  const t = useStatementCopy();
  const [params, setParams] = useSearchParams();
  const filter = new URLSearchParams();
  for (const k of ['from', 'to', 'entity_id', 'as_of']) if (params.get(k)) filter.set(k, params.get(k)!);
  const context = filter.toString();
  const query = useChronicleQuery(`/api/chronicle/statement-timeline?${filter}`, { identityBound: true });
  const data = readView<TimelineView>(query.payload, 'timeline');
  const set = (key: string, value: string) => {
    const p = new URLSearchParams(params);
    if (value) p.set(key, value);
    else p.delete(key);
    setParams(p);
  };
  const segments = (s: Statement) =>
    periodYears(s.valid_from, s.valid_to, params.get('from'), s.ended && !s.valid_to ? null : params.get('to'));
  const entries = data
    ? [
        ...data.occurrences.map((o) => ({ ...o, statement: null as Statement | null })),
        ...data.unfiled.map((s) => ({
          id: s.id,
          title: s.content,
          date: s.valid_from || '',
          statements: 1,
          parts: 0,
          people: [{ id: s.subject_id, name: s.subject || `#${s.subject_id}` }],
          place: null,
          tellings: 1,
          statement: s,
        })),
      ].sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id)
    : [];
  const filters = (
    <div data-timeline-workbench className="flex flex-wrap items-center gap-[8px]">
      <EntityFilter label={t('about')} value={params.get('entity_id') || ''} onChange={(v) => set('entity_id', v)} />
      {(
        [
          ['from', 'from'],
          ['to', 'to'],
          ['as_of', 'asOf'],
        ] as const
      ).map(([key, label]) => (
        <label
          key={key}
          className="flex h-[32px] min-w-0 items-center gap-[6px] rounded-sm bg-surface px-[10px] shadow-[inset_0_0_0_1px_var(--border-strong)] hover:shadow-[inset_0_0_0_1px_var(--text-disabled)] focus-within:shadow-[inset_0_0_0_2px_var(--accent)]"
        >
          <span className="shrink-0 text-[12px] leading-[16px] text-text-muted">{t(label)}</span>
          <input
            aria-label={t(label)}
            type="text"
            inputMode="numeric"
            placeholder={t('datePlaceholder')}
            value={params.get(key) || ''}
            onChange={(e) => set(key, e.target.value)}
            className="w-[92px] min-w-0 bg-transparent text-[13px] leading-[18px] text-text outline-none placeholder:text-text-placeholder"
          />
          {key === 'as_of' && (
            <span className="relative flex size-[16px] shrink-0 items-center justify-center text-text-muted">
              <CalendarDays size={14} aria-hidden />
              <input
                type="date"
                tabIndex={-1}
                aria-label={`${t(label)} ${t('day')}`}
                value={/^\d{4}-\d{2}-\d{2}$/.test(params.get(key) || '') ? params.get(key)! : ''}
                onChange={(e) => set(key, e.target.value)}
                className="absolute inset-0 cursor-pointer opacity-0"
              />
            </span>
          )}
        </label>
      ))}
    </div>
  );
  return (
    <ReadShell title={t('timeline')} header={filters}>
      {data && !query.error ? (
        <>
          {data.truncated && <Notice tone="warn">{t('narrow')}</Notice>}
          <ReadSection title={t('periods')}>
            <PeriodYearBlocks periods={data.periods} segments={segments} />
            {data.periods.some((s) => !s.valid_from && !params.get('from') && !segments(s).length) && (
              <StatementTable
                compact
                statements={data.periods.filter((s) => !s.valid_from && !params.get('from') && !segments(s).length)}
              />
            )}
          </ReadSection>
          <ReadSection title={t('happened')}>
            <div className="timeline-table flex flex-col rounded-md border border-border bg-surface p-[4px]">
              <div className="timeline-grid timeline-header px-[12px] py-[8px] text-[12px] leading-[16px] text-text-muted">
                {(['time', 'occurrence', 'people', 'place', 'statementCount', 'told'] as const).map((key) => (
                  <span key={key}>{t(key)}</span>
                ))}
              </div>
              {entries.map((o, index) => (
                <Fragment key={`${o.statement ? 'statement' : 'occurrence'}-${o.id}`}>
                  {(!index || o.date?.slice(0, 7) !== entries[index - 1].date?.slice(0, 7)) && (
                    <h3 className="px-[12px] pb-[4px] pt-[12px] text-[12px] font-semibold leading-[16px] text-text-secondary">
                      {o.date?.slice(0, 7) || t('unknown')}
                    </h3>
                  )}
                  <div
                    className={`timeline-grid flex flex-col gap-[4px] rounded-sm px-[12px] py-[8px] ${o.statement ? '' : ROW_HOVER}`}
                  >
                    <div className="timeline-date flex flex-col gap-[2px]">
                      <span className="text-[13px] leading-[18px]">{o.date || t('unknown')}</span>
                      {/^\d{4}-\d{2}-\d{2}$/.test(o.date) && (
                        <TextLink intent="inline" to={`/m/chronicle/day/${o.date}`} className="self-start text-[12px]">
                          {t('day')}
                        </TextLink>
                      )}
                    </div>
                    {o.statement ? (
                      <div className="min-w-0">
                        <p>{o.title}</p>
                        <details className="mt-1">
                          <summary className="cursor-pointer text-[12px] text-link">{t('expand')}</summary>
                          <p className="mt-2 whitespace-pre-wrap text-text-secondary">
                            {o.statement.excerpt || t('unknown')}
                          </p>
                          <TextLink intent="go" to={fragmentHref(o.statement.fragment_id, o.statement.id)}>
                            {t('fragment')}
                          </TextLink>
                        </details>
                      </div>
                    ) : (
                      <TextLink
                        intent="row"
                        to={`${occurrenceHref(o.id)}${context ? `?${context}` : ''}`}
                        className={`min-w-0 font-medium ${STRETCHED_LINK}`}
                      >
                        {o.title}
                      </TextLink>
                    )}
                    <div className="flex flex-wrap gap-x-2">
                      {o.people?.map((p) => (
                        <NamedEntity key={p.id} id={p.id} name={p.name} fallback={t('unknown')} />
                      ))}
                    </div>
                    <div className={o.place ? '' : 'text-text-secondary'}>
                      {o.place ? (
                        <NamedEntity id={o.place.id} name={o.place.name} fallback={t('unknown')} />
                      ) : (
                        t('unknown')
                      )}
                    </div>
                    <span className="tabular-nums">
                      <span className="timeline-mobile-label mr-2 text-text-muted">{t('statementCount')}</span>
                      {o.statements}
                    </span>
                    <span className="tabular-nums">
                      <span className="timeline-mobile-label mr-2 text-text-muted">{t('told')}</span>
                      {o.tellings ?? t('unknown')}
                    </span>
                  </div>
                </Fragment>
              ))}
              {!entries.length && <p className="p-4 text-text-muted">{t('empty')}</p>}
            </div>
          </ReadSection>
        </>
      ) : (
        <ReadStatus query={query} />
      )}
    </ReadShell>
  );
}
