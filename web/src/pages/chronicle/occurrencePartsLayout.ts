export interface DatedPart {
  id: number;
  date: string | null;
  time: { from: string; to: string } | null;
}

export type PartColumn = { kind: 'day'; day: string } | { kind: 'gap'; days: number };

export interface PlacedPart<T> {
  part: T;
  lane: number;
  first: number;
  last: number;
  days: number;
}

export interface PartsLayout<T> {
  columns: PartColumn[];
  columnYears: boolean;
  placed: Array<PlacedPart<T>>;
  lanes: number;
  uncertain: Array<{ period: string; parts: T[] }>;
  periodYears: boolean;
  undated: T[];
  byDay: Array<{ day: string; parts: Array<PlacedPart<T>> }>;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD = /^\d{4}(?:-\d{2})?$/;
const MS_PER_DAY = 86_400_000;

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / MS_PER_DAY;
const dayString = (n: number) => new Date(n * MS_PER_DAY).toISOString().slice(0, 10);
const isDay = (value: string) =>
  DAY.test(value) && Number.isFinite(dayNumber(value)) && dayString(dayNumber(value)) === value;
const isPeriod = (value: string) =>
  PERIOD.test(value) && (value.length === 4 || (+value.slice(5) >= 1 && +value.slice(5) <= 12));

export function layoutParts<T extends DatedPart>(parts: T[]): PartsLayout<T> {
  const dated: Array<{ part: T; start: number; end: number; order: number }> = [];
  const periods = new Map<string, T[]>();
  const undated: T[] = [];
  parts.forEach((part, order) => {
    const date = part.date;
    if (date && isDay(date)) {
      const start = dayNumber(date);
      const to = part.time?.to;
      const end = to && isDay(to) && dayNumber(to) > start ? dayNumber(to) : start;
      dated.push({ part, start, end, order });
    } else if (date && isPeriod(date)) {
      periods.set(date, [...(periods.get(date) ?? []), part]);
    } else {
      undated.push(part);
    }
  });
  dated.sort((a, b) => a.start - b.start || a.order - b.order);

  const covered = new Set<number>();
  for (const d of dated) for (let n = d.start; n <= d.end; n++) covered.add(n);
  const days = [...covered].sort((a, b) => a - b);
  const columns: PartColumn[] = [];
  const columnOf = new Map<number, number>();
  days.forEach((n, i) => {
    if (i && n - days[i - 1] > 1) columns.push({ kind: 'gap', days: n - days[i - 1] - 1 });
    columnOf.set(n, columns.length);
    columns.push({ kind: 'day', day: dayString(n) });
  });

  const laneEnds: number[] = [];
  const placed = dated.map(({ part, start, end }) => {
    let lane = laneEnds.findIndex((laneEnd) => laneEnd < start);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = end;
    return { part, lane, first: columnOf.get(start)!, last: columnOf.get(end)!, days: end - start + 1 };
  });

  const byDay: PartsLayout<T>['byDay'] = [];
  for (const p of placed) {
    const day = (columns[p.first] as { day: string }).day;
    if (byDay.at(-1)?.day === day) byDay.at(-1)!.parts.push(p);
    else byDay.push({ day, parts: [p] });
  }

  const uncertain = [...periods]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, list]) => ({ period, parts: list }));
  const columnYearSet = new Set(days.map((n) => dayString(n).slice(0, 4)));
  const allYears = new Set([...columnYearSet, ...uncertain.map((g) => g.period.slice(0, 4))]);
  return {
    columns,
    columnYears: columnYearSet.size > 1,
    placed,
    lanes: laneEnds.length,
    uncertain,
    periodYears: allYears.size > 1,
    undated,
    byDay,
  };
}
