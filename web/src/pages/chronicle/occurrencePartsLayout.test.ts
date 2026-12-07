import { describe, expect, it } from 'vitest';
import { layoutParts, type DatedPart } from './occurrencePartsLayout';

let next = 1;
const part = (date: string | null, to?: string): DatedPart => ({
  id: next++,
  date,
  time: date ? { from: date, to: to ?? date } : null,
});
const where = (layout: ReturnType<typeof layoutParts>, p: DatedPart) => {
  const placed = layout.placed.find((x) => x.part === p)!;
  return [placed.lane, placed.first, placed.last];
};

describe('layoutParts', () => {
  it('opens a column only for days with parts and stacks same-day parts in their given order', () => {
    const a = part('2026-05-01');
    const b = part('2026-05-01');
    const c = part('2026-05-02');
    const layout = layoutParts([a, b, c]);
    expect(layout.columns).toEqual([
      { kind: 'day', day: '2026-05-01' },
      { kind: 'day', day: '2026-05-02' },
    ]);
    expect(where(layout, a)).toEqual([0, 0, 0]);
    expect(where(layout, b)).toEqual([1, 0, 0]);
    expect(where(layout, c)).toEqual([0, 1, 1]);
    expect(layout.lanes).toBe(2);
    expect(layout.columnYears).toBe(false);
  });

  it('spans a multi-day part over the days it covers and keeps its lane busy until it ends', () => {
    const before = part('2026-05-01');
    const stay = part('2026-05-02', '2026-05-04');
    const during = part('2026-05-03');
    const after = part('2026-05-05');
    const layout = layoutParts([before, stay, during, after]);
    expect(layout.columns.map((c) => (c.kind === 'day' ? c.day.slice(5) : c.days))).toEqual([
      '05-01',
      '05-02',
      '05-03',
      '05-04',
      '05-05',
    ]);
    expect(where(layout, stay)).toEqual([0, 1, 3]);
    expect(layout.placed.find((p) => p.part === stay)!.days).toBe(3);
    expect(where(layout, during)).toEqual([1, 2, 2]);
    expect(where(layout, after)).toEqual([0, 4, 4]);
  });

  it('puts one gap column between days that are apart and marks headers that cross a year', () => {
    const layout = layoutParts([part('2025-12-30'), part('2026-01-02')]);
    expect(layout.columns).toEqual([
      { kind: 'day', day: '2025-12-30' },
      { kind: 'gap', days: 2 },
      { kind: 'day', day: '2026-01-02' },
    ]);
    expect(layout.columnYears).toBe(true);
  });

  it('places parts given out of order by their start day', () => {
    const late = part('2026-05-03');
    const early = part('2026-05-01');
    const layout = layoutParts([late, early]);
    expect(layout.placed.map((p) => p.part)).toEqual([early, late]);
  });

  it('groups month-only and year-only parts by period and keeps undated parts apart', () => {
    const day = part('2026-05-01');
    const may = part('2026-05');
    const may2 = part('2026-05');
    const year = part('2025');
    const none = part(null);
    const layout = layoutParts([day, may, none, year, may2]);
    expect(layout.placed.map((p) => p.part)).toEqual([day]);
    expect(layout.uncertain).toEqual([
      { period: '2025', parts: [year] },
      { period: '2026-05', parts: [may, may2] },
    ]);
    expect(layout.periodYears).toBe(true);
    expect(layout.undated).toEqual([none]);
  });

  it('ignores an end that is not a later full day', () => {
    const layout = layoutParts([{ id: 1, date: '2026-05-02', time: { from: '2026-05-01', to: '2026-05' } }]);
    expect(layout.columns).toEqual([{ kind: 'day', day: '2026-05-02' }]);
  });

  it('treats dates that are not real days or months as undated', () => {
    const parts = ['2026-02-30', '2026-13-01', '2026-00-05', '2026-13'].map((date) => part(date));
    const layout = layoutParts(parts);
    expect(layout.columns).toEqual([]);
    expect(layout.uncertain).toEqual([]);
    expect(layout.undated).toEqual(parts);
    const leap = layoutParts([{ id: 99, date: '2028-02-28', time: { from: '2028-02-28', to: '2028-02-30' } }]);
    expect(leap.columns).toEqual([{ kind: 'day', day: '2028-02-28' }]);
  });

  it('lays out a single part, and nothing at all for no parts', () => {
    const only = part('2026-05-01');
    expect(layoutParts([only]).placed).toHaveLength(1);
    expect(layoutParts([])).toMatchObject({ columns: [], placed: [], lanes: 0, uncertain: [], undated: [] });
  });

  it('lists parts by start day for the narrow layout, a multi-day part once', () => {
    const stay = part('2026-05-02', '2026-05-04');
    const other = part('2026-05-03');
    const layout = layoutParts([stay, other]);
    expect(layout.byDay.map((d) => [d.day, d.parts.map((p) => p.part)])).toEqual([
      ['2026-05-02', [stay]],
      ['2026-05-03', [other]],
    ]);
  });
});
