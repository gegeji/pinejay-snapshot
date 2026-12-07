import { Link } from 'react-router-dom';
import { NamedEntity, fragmentHref, useStatementCopy, type Statement } from './statementRead';

export interface YearSegment {
  year: number;
  start: number;
  end: number;
}
export function periodYears(
  from: string | null | undefined,
  to: string | null | undefined,
  rangeFrom?: string | null,
  rangeTo?: string | null,
): YearSegment[] {
  const bound = (s: string | null | undefined, last: boolean): string | null => {
    if (!s || !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(s)) return null;
    if (s.length === 4) return `${s}-${last ? '12-31' : '01-01'}`;
    if (s.length === 7) {
      const days = new Date(Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)), 0)).getUTCDate();
      return `${s}-${last ? String(days).padStart(2, '0') : '01'}`;
    }
    return s;
  };
  const lo = bound(rangeFrom, false);
  const hi = bound(rangeTo, true);
  let start = bound(from, false) || lo;
  let end = bound(to, true) || hi;
  if (!start) return [];
  end ||= `${start.slice(0, 4)}-12-31`;
  if (lo && start < lo) start = lo;
  if (hi && end > hi) end = hi;
  if (start > end) return [];
  const a = Number(start.slice(0, 4));
  const b = Number(end.slice(0, 4));
  if (!Number.isInteger(b) || b < a || b - a > 200) return [];
  const month = (s: string, last: boolean) => {
    const m = Number(s.slice(5, 7));
    const d = Number(s.slice(8, 10));
    const days = new Date(Date.UTC(Number(s.slice(0, 4)), m, 0)).getUTCDate();
    return last ? m - (days - d) / days : m + (d - 1) / days;
  };
  return Array.from({ length: b - a + 1 }, (_, i) => ({
    year: a + i,
    start: i === 0 ? month(start, false) : 1,
    end: a + i === b ? month(end, true) : 12,
  }));
}

export function PeriodYearBlocks({
  periods,
  segments,
}: {
  periods: Statement[];
  segments: (s: Statement) => YearSegment[];
}) {
  const t = useStatementCopy();
  const years = [...new Set(periods.flatMap((s) => segments(s).map((x) => x.year)))].sort((a, b) => a - b);
  return (
    <>
      {years.map((year) => (
        <div key={year} className="flex flex-col gap-[10px] rounded-[12px] border border-border bg-surface p-4">
          <div className="grid gap-3 md:grid-cols-[300px_minmax(0,1fr)] md:gap-5">
            <h3 className="text-[15px] font-semibold leading-[20px] text-text">{year}</h3>
            <div className="grid grid-cols-12 text-[12px] leading-[16px] text-text-muted">
              {Array.from({ length: 12 }, (_, i) => (
                <span key={i} className="border-l border-border pl-[4px]">
                  {String(i + 1).padStart(2, '0')}
                </span>
              ))}
            </div>
          </div>
          {periods
            .filter((s) => segments(s).some((x) => x.year === year))
            .map((s) => {
              const segment = segments(s).find((x) => x.year === year)!;
              return (
                <div key={s.id} className="grid gap-2 md:grid-cols-[300px_minmax(0,1fr)] md:items-center md:gap-5">
                  <div className="flex items-baseline gap-3">
                    <span className="shrink-0 md:w-[72px]">
                      <NamedEntity id={s.subject_id} name={s.subject} fallback={t('unknown')} />
                    </span>
                    <Link to={fragmentHref(s.fragment_id, s.id)} className="min-w-0 break-words text-text">
                      {s.content}
                    </Link>
                  </div>
                  <div className="relative flex flex-col justify-center gap-1 max-md:ml-0">
                    <div
                      className={`flex h-6 items-center overflow-hidden rounded-[6px] px-[10px] ${s.valid_to || s.ended ? 'bg-tag text-text-secondary' : 'bg-accent-soft text-text'}`}
                      style={{
                        marginLeft: `${((segment.start - 1) / 12) * 100}%`,
                        width: `${((segment.end + 1 - segment.start) / 12) * 100}%`,
                      }}
                      title={`${s.valid_from || t('unknown')}${t('rangeJoin')}${s.valid_to || t('unknown')}`}
                    >
                      <span className="hidden truncate text-[12px] leading-[16px] md:block">
                        {`${s.valid_from || t('unknown')}${t('rangeJoin')}${s.valid_to || t('unknown')}`}
                      </span>
                    </div>
                    <span className="text-[12px] leading-[16px] text-text-secondary md:hidden">
                      {`${s.valid_from || t('unknown')}${t('rangeJoin')}${s.valid_to || t('unknown')}`}
                    </span>
                  </div>
                </div>
              );
            })}
        </div>
      ))}
    </>
  );
}
