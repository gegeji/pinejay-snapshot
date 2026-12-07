import { shortDateTime } from './auditShared';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { message } from '../../../../src/shared/i18n/messages';
import { ROW_HOVER, STRETCHED_LINK, TextLink } from '../../components/ui/TextLink';
import { FINDING_GROUPS, parseBoardFinding } from '../../hooks/useCheckFindingBoard';
import { isMultiSection, useChronicleQuery, type ChronicleQueryState } from '../../hooks/useChronicleQuery';
import { useLocale, useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { formatCount } from './auditShared';
import { HandlingDot, type Handling } from './checkCases';
import { checkName, clarificationHref, useIssueLinkState } from './checkShared';
import { CARD, Pager, SectionTitle, readSection, sectionPath } from './entityProfileTables';
import { ReadStatus, occurrenceHref, useStatementCopy, useStatementPhrase } from './statementRead';

const OCCURRENCE_PAGE = 10;
const HEAD = 'text-[12px] leading-[16px] text-text-muted';

export function EntityQuestions({ rows }: { rows: Array<Record<string, unknown>> }) {
  const issueState = useIssueLinkState();
  const t = useStatementCopy();
  const locale = useLocale();
  if (rows.length === 0) return null;
  const total = Number(rows[0]?.total_count);
  const count = Number.isSafeInteger(total) && total >= rows.length ? total : rows.length;
  return (
    <section className="flex flex-col gap-2">
      <SectionTitle title={t('pendingQuestions')} count={formatCount(count, locale)} warn />
      <div className={CARD}>
        {rows.map((row) => (
          <Link
            key={String(row.id)}
            to={clarificationHref(String(row.id))}
            state={issueState}
            className={cn(
              'flex flex-col gap-[2px] border-b border-border px-3 py-[9px] last:border-b-0 md:flex-row md:items-center md:gap-4 md:px-4',
              ROW_HOVER,
            )}
          >
            <span
              title={String(row.question)}
              className="min-w-0 truncate text-[13px] leading-[17px] text-text md:flex-1 md:overflow-visible md:text-clip md:whitespace-normal md:break-words md:leading-[18px]"
            >
              {String(row.question)}
            </span>
            {row.created_at != null && (
              <span className="shrink-0 font-mono text-[12px] leading-[16px] text-text-muted md:w-24 md:text-right">
                {String(row.created_at).slice(0, 10)}
              </span>
            )}
          </Link>
        ))}
      </div>
    </section>
  );
}

export function EntityChecks({ query }: { query: ChronicleQueryState }) {
  const m = useMessage();
  const locale = useLocale();
  const n = (v: number) => formatCount(v, locale);
  const result = isMultiSection(query.payload) && !query.error ? query.payload : null;
  const section = (heading: string) => result?.sections.find((s) => s.heading === heading)?.table.rows;
  const counts = new Map((section('Counts') ?? []).map((r) => [String(r.state), Number(r.n) || 0]));
  const total = Number(section('Findings page')?.[0]?.total) || 0;
  const newest = section('Findings')?.[0];
  const latest = newest ? parseBoardFinding(newest) : null;
  const groups = FINDING_GROUPS.filter((g): g is Handling => g !== 'all' && (counts.get(g) ?? 0) > 0);
  return (
    <section className="flex flex-col gap-2" data-entity-checks>
      {result ? (
        <div className={cn(CARD, 'flex flex-col gap-[10px] p-4')}>
          <h2 className="text-[15px] font-semibold leading-[22px] text-text">
            {m(message('checksHome.entity.card.title', {}))}
          </h2>
          <p className="text-[13px] leading-[18px] text-text-muted">
            {m(message('checksHome.entity.card.findings', { n: n(total) }))}
          </p>
          {groups.length > 0 ? (
            <div className="flex flex-col gap-[8px]">
              {groups.map((g) => (
                <div
                  key={g}
                  className="flex items-baseline justify-between gap-3 text-[13px] leading-[18px]"
                  data-card-row={g}
                >
                  <HandlingDot handling={g} m={m} className="text-[13px] leading-[18px]" />
                  <span className="tabular-nums text-text">{n(counts.get(g) ?? 0)}</span>
                </div>
              ))}
            </div>
          ) : null}
          {latest?.checkedAt ? (
            <div className="flex flex-col gap-[10px] border-t border-border pt-[10px]">
              <p className="flex flex-wrap items-baseline gap-x-[6px] text-[12px] leading-[16px] text-text-muted">
                <span>
                  {m(
                    message('checksHome.entity.card.latest', {
                      when: shortDateTime(latest.checkedAt),
                      check: checkName(latest.kind ?? '', m),
                    }),
                  )}
                </span>
              </p>
            </div>
          ) : null}
        </div>
      ) : (
        <ReadStatus query={query} />
      )}
    </section>
  );
}

interface OccurrenceRow {
  id: number;
  title: string;
  date: string | null;
  statements?: number;
}

export function EntityOccurrences({ id, asOf, count }: { id: string; asOf: string; count: number }) {
  const t = useStatementCopy();
  const phrase = useStatementPhrase();
  const locale = useLocale();
  const [offset, setOffset] = useState(0);
  const query = useChronicleQuery(count > 0 ? sectionPath(id, 'occurrences', offset, OCCURRENCE_PAGE, asOf) : null, {
    identityBound: true,
  });
  if (count <= 0) return null;
  const page = readSection<OccurrenceRow>(query.payload);
  const slice = asOf ? `&as_of=${encodeURIComponent(asOf)}` : '';
  return (
    <section className="flex flex-col gap-2">
      <SectionTitle
        title={t('occurrenceCount')}
        count={formatCount(page?.total ?? count, locale)}
        action={
          <TextLink
            intent="go"
            to={`/m/chronicle/timeline?entity_id=${encodeURIComponent(id)}${slice}`}
            className="text-[13px] leading-[18px]"
          >
            {t('openTimeline')}
          </TextLink>
        }
      />
      <div className={CARD}>
        <div className={cn(HEAD, 'hidden items-center gap-3 border-b border-border px-4 py-2 md:flex')}>
          <span className="w-[76px] shrink-0">{t('date')}</span>
          <span className="min-w-0 flex-1">{t('thing')}</span>
          <span className="min-w-12 shrink-0 whitespace-nowrap text-right">{t('title')}</span>
        </div>
        {page && !query.error ? (
          <>
            {page.rows.map((o) => (
              <div
                key={o.id}
                className={cn('flex items-center gap-3 border-b border-border px-3 py-2 md:px-4', ROW_HOVER)}
              >
                <span
                  className={cn(
                    'w-[76px] shrink-0 text-[12px] leading-4',
                    o.date ? 'font-mono text-text-secondary' : 'text-text-muted',
                  )}
                >
                  {o.date || t('dateUndetermined')}
                </span>
                <Link
                  to={`${occurrenceHref(o.id)}?entity_id=${encodeURIComponent(id)}${slice}`}
                  className={cn('min-w-0 flex-1 break-words text-[13px] leading-[18px] text-text', STRETCHED_LINK)}
                >
                  {o.title}
                </Link>
                <span className="min-w-12 shrink-0 whitespace-nowrap text-right font-mono text-[12px] leading-4 text-text-secondary">
                  {o.statements != null ? phrase.statementTally(o.statements) : ''}
                </span>
              </div>
            ))}
            <Pager
              offset={page.offset}
              shown={page.rows.length}
              total={page.total}
              pageSize={OCCURRENCE_PAGE}
              onPage={setOffset}
              unit="occurrences"
              className="py-2"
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
