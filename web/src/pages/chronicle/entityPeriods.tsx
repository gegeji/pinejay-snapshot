import { useEffect, useState } from 'react';

import { useChronicleQuery } from '../../hooks/useChronicleQuery';
import { useLocale } from '../../i18n';
import { TextLink } from '../../components/ui/TextLink';
import { cn } from '../../lib/cn';
import { formatCount } from './auditShared';
import { CARD, SectionTitle } from './entityProfileTables';
import { periodYears } from './periodChart';
import { NamedEntity, readView, useStatementCopy, useStatementPhrase, type Statement } from './statementRead';

interface TimelineView {
  view: 'timeline';
  periods: Statement[];
}

export interface PeriodBar {
  statement: Statement;
  offset: number;
  length: number;
  closed: boolean;
}

export function periodBars(periods: Statement[], lastYear: number): { first: number; last: number; bars: PeriodBar[] } {
  const placed = periods
    .map((statement) => {
      const closed = Boolean(statement.valid_to);
      const years = periodYears(statement.valid_from, closed ? statement.valid_to : null);
      return years.length && statement.valid_from ? { statement, closed, years } : null;
    })
    .filter((x) => x !== null);
  if (!placed.length) return { first: lastYear, last: lastYear, bars: [] };
  const first = Math.min(...placed.map((p) => p.years[0]!.year));
  const last = Math.max(lastYear, ...placed.map((p) => p.years.at(-1)!.year));
  const bars = placed.map(({ statement, closed, years }) => {
    const head = years[0]!;
    const tail = years.at(-1)!;
    const offset = (head.year - first) * 12 + head.start - 1;
    const end = (tail.year - first) * 12 + tail.end;
    return { statement, closed, offset, length: Math.max(end - offset, 0.1) };
  });
  return { first, last, bars };
}

const YEAR_STEPS = [1, 2, 5, 10, 20, 50];
const MAX_YEAR_LABELS = 14;
const FULL_YEAR_PX = 40;
const SHORT_YEAR_PX = 24;

function useAxisWidth(): [(el: HTMLDivElement | null) => void, number] {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setWidth(w);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return [setEl, width];
}

export function EntityPeriods({ id, asOf, labels }: { id: string; asOf: string; labels: Map<string, string> }) {
  const t = useStatementCopy();
  const phrase = useStatementPhrase();
  const locale = useLocale();
  const [axisRef, axisWidth] = useAxisWidth();
  const query = useChronicleQuery(
    `/api/chronicle/statement-timeline?${new URLSearchParams({ entity_id: id, ...(asOf ? { as_of: asOf } : {}) })}`,
    { identityBound: true },
  );
  const data = readView<TimelineView>(query.payload, 'timeline');
  const lastYear = Number((asOf || new Date().toISOString()).slice(0, 4));
  const { first, last, bars } = periodBars(data?.periods ?? [], lastYear);
  if (!bars.length) return null;
  const total = (last - first + 1) * 12;
  const count = last - first + 1;
  const slot = axisWidth / count;
  const step =
    YEAR_STEPS.find((n) => n * slot >= SHORT_YEAR_PX && count / n <= MAX_YEAR_LABELS) ??
    YEAR_STEPS[YEAR_STEPS.length - 1];
  const yearLabelled = (i: number, year: number) =>
    year % step === 0 && i * slot >= FULL_YEAR_PX && i * slot + SHORT_YEAR_PX <= axisWidth - FULL_YEAR_PX;
  const years = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const slice = asOf ? `&as_of=${encodeURIComponent(asOf)}` : '';
  const range = (s: Statement) =>
    s.valid_to
      ? `${s.valid_from}${t('rangeJoin')}${s.valid_to}`
      : s.ended === 1
        ? phrase.periodSinceEnded(s.valid_from!)
        : phrase.periodSince(s.valid_from!);
  const label = (s: Statement) => (s.attribute && labels.get(s.attribute)) || t('attribute');
  const content = (s: Statement) =>
    s.object_id ? <NamedEntity id={s.object_id} name={s.object} fallback={s.content} /> : s.value || s.content;
  const track = (bar: PeriodBar, desktop: boolean) => {
    const endAnchored = bar.offset * 2 > total;
    return (
      <>
        <span style={{ flexGrow: bar.offset, flexBasis: 0 }} />
        <span
          className={cn(
            'flex min-w-0 items-center',
            desktop ? (endAnchored ? 'h-6 justify-end pr-[10px]' : 'h-6 pl-[10px]') : 'h-[6px]',
            desktop
              ? bar.closed
                ? 'overflow-visible rounded-[6px] bg-hover'
                : 'overflow-visible rounded-l-[6px]'
              : bar.closed
                ? 'rounded-[3px] bg-border-strong'
                : 'rounded-l-[3px]',
          )}
          style={{
            flexGrow: bar.length,
            flexBasis: 0,
            ...(bar.closed
              ? {}
              : {
                  backgroundImage: desktop
                    ? 'linear-gradient(in oklab 90deg, var(--bg-hover) 60%, transparent 100%)'
                    : 'linear-gradient(in oklab 90deg, var(--border-strong) 50%, transparent 100%)',
                }),
          }}
        >
          {desktop && (
            <span className="w-max whitespace-nowrap font-mono text-[12px] leading-4 text-text-muted">
              {range(bar.statement)}
            </span>
          )}
        </span>
        <span style={{ flexGrow: Math.max(total - bar.offset - bar.length, 0), flexBasis: 0 }} />
      </>
    );
  };
  return (
    <section className="flex flex-col gap-2" data-entity-periods>
      <SectionTitle
        title={t('periods')}
        count={formatCount(bars.length, locale)}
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
      <div data-layout="wide" className={cn(CARD, 'hidden flex-col gap-[10px] px-4 pb-4 pt-3 md:flex')}>
        <div className="flex items-end gap-4">
          <span className="w-60 shrink-0" />
          <div
            ref={axisRef}
            className="relative flex h-[18px] min-w-0 flex-1"
            data-period-axis
            data-axis-width={Math.round(axisWidth)}
          >
            {years.map((year, i) => (
              <span
                key={year}
                className={cn(
                  'min-w-0 flex-1 basis-0 border-l',
                  i === 0 || i === years.length - 1 ? 'border-border-strong' : 'border-border',
                )}
              />
            ))}
            {years.map((year, i) => {
              const isFirst = i === 0;
              const isLast = i === years.length - 1;
              if (!isLast && !isFirst && !yearLabelled(i, year)) return null;
              return (
                <span
                  key={`label-${year}`}
                  data-year-label
                  className={cn(
                    'absolute top-0 whitespace-nowrap pl-1 font-mono',
                    isFirst || isLast
                      ? 'text-[13px] font-bold leading-[18px] text-text'
                      : 'text-[12px] leading-4 text-text-muted',
                  )}
                  style={isLast ? { right: 0 } : { left: `${(i / years.length) * 100}%` }}
                >
                  {isFirst || isLast ? year : String(year).slice(2)}
                </span>
              );
            })}
          </div>
        </div>
        {bars.map((bar) => (
          <div key={bar.statement.id} className="flex items-center gap-4">
            <div className="flex w-60 shrink-0 items-baseline gap-3">
              <span className="w-14 shrink-0 text-[13px] leading-5 text-text-muted">{label(bar.statement)}</span>
              <span className="min-w-0 break-words text-[13px] leading-5 text-text">{content(bar.statement)}</span>
            </div>
            <div className="flex min-w-0 flex-1 items-center">{track(bar, true)}</div>
          </div>
        ))}
      </div>
      <div data-layout="narrow" className={cn(CARD, 'flex flex-col px-3 pb-2 pt-1 md:hidden')}>
        <div className="flex justify-between border-b border-border pb-1 pt-2 font-mono text-[13px] font-bold leading-[18px] text-text">
          <span>{first}</span>
          <span>{last}</span>
        </div>
        {bars.map((bar) => (
          <div
            key={bar.statement.id}
            className="flex flex-col gap-[6px] border-b border-border py-[10px] last:border-b-0 last:pb-1"
          >
            <div className="flex items-baseline gap-2">
              <span className="w-14 shrink-0 text-[13px] leading-[18px] text-text-muted">{label(bar.statement)}</span>
              <span className="min-w-0 flex-1 break-words text-[13px] leading-[18px] text-text">
                {content(bar.statement)}
              </span>
              <span className="shrink-0 font-mono text-[12px] leading-4 text-text-muted">{range(bar.statement)}</span>
            </div>
            <div className="flex h-[6px] shrink-0">{track(bar, false)}</div>
          </div>
        ))}
      </div>
    </section>
  );
}
