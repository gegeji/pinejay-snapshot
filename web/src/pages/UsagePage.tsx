import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { RefreshCw } from 'lucide-react';
import { textLinkClass } from '../components/ui/TextLink';
import { Link } from 'react-router-dom';

import { Button } from '../components/ui/Button';
import { ChartFrame, type LegendItem } from '../components/ui/CodeBlock';
import { FilterSelect } from '../components/ui/FilterSelect';
import { Table, TableCell, TableHead, TableRow } from '../components/ui/ListRow';
import { InlineNotice, PageBody, PageHeader, PageScaffold } from '../components/ui/PageScaffold';
import { Segment } from '../components/ui/Segment';
import { useRuntimeFormat } from '../hooks/useRuntimeFormat';
import {
  USAGE_COLLECTION_START,
  aggregateUsageByKey,
  isPreCollectionBucket,
  sumUsageTotals,
  unpricedTurnsOf,
  useUsageLens,
  type UsageGranularity,
  type UsageGroupBy,
  type UsageKeyTotal,
  type UsageRollup,
  type UsageSeriesRow,
} from '../hooks/useUsageLens';
import { useLocale, useMessage } from '../i18n';
import { cn } from '../lib/cn';
import { groupPath } from '../lib/links';
import { message } from '../../../src/shared/i18n/messages';

type RuntimeFormat = ReturnType<typeof useRuntimeFormat>;
type MessageRenderer = ReturnType<typeof useMessage>;
type Metric = 'tokens' | 'cost';
type TableView = 'totals' | 'buckets';

const NO_VALUE = '—';
const PARTIAL_MARK = ' *';
const OTHER_KEY = '__other__';
const TOP_N = 3;
const DEFAULT_ROWS = 8;
const SERIES_COLORS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)'];
const OTHER_COLOR = 'var(--chart-other)';

const FALLBACK_WIDTH = 1000;
const CHART_HEIGHT = 222;
const PLOT_LEFT = 44;
const PLOT_TOP = 6;
const PLOT_BOTTOM = 196;
const LABEL_Y = 216;
const TICKS = 4;
const MAX_BAR_WIDTH = 24;
const TOOLTIP_WIDTH = 224;

function rowValue(row: Pick<UsageSeriesRow, 'tokensIn' | 'tokensOut' | 'costUsd'>, metric: Metric): number {
  return metric === 'tokens' ? row.tokensIn + row.tokensOut : row.costUsd;
}

function tokenCompact(value: number, format: RuntimeFormat): string {
  const abs = Math.abs(value);
  if (abs < 1000) return format.number(Math.round(value));
  if (abs < 10_000) return `${format.number(Number((value / 1000).toFixed(1)))}K`;
  if (abs < 999_500) return `${format.number(Math.round(value / 1000))}K`;
  if (abs < 999_950_000) return `${format.number(Number((value / 1_000_000).toFixed(1)))}M`;
  return `${format.number(Number((value / 1_000_000_000).toFixed(1)))}B`;
}

function niceStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const exponent = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / exponent;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * exponent;
}

function metricText(value: number, metric: Metric, format: RuntimeFormat): string {
  return metric === 'tokens' ? tokenCompact(value, format) : format.cost(value);
}

function costWithUnpriced(
  cost: { costUsd: number; costKnownTurns: number; estimatedCostUsd: number },
  unpriced: number,
  m: MessageRenderer,
  format: RuntimeFormat,
): string | null {
  if (cost.costKnownTurns === 0) return unpriced > 0 ? m(message('usage.unpriced', { n: unpriced })) : null;
  const amount = format.cost(cost.costUsd, cost.estimatedCostUsd > 0);
  return unpriced > 0 ? m(message('usage.costWithUnpriced', { amount, n: unpriced })) : amount;
}

function costDetail(rollup: UsageRollup, lowerBound: boolean, m: MessageRenderer, format: RuntimeFormat): string {
  const detail = costWithUnpriced(
    rollup.costKnown ? rollup : { ...rollup, costKnownTurns: 0 },
    unpricedTurnsOf(rollup),
    m,
    format,
  );
  if (detail === null) return m(message('usage.costUnknown', {}));
  return lowerBound && rollup.costKnown ? `≥ ${detail}` : detail;
}

function cacheDetail(
  tokens: number,
  knownTurns: number,
  totalTurns: number,
  m: MessageRenderer,
  format: RuntimeFormat,
): string {
  if (knownTurns === 0) return m(message('usage.unknown', {}));
  const value = tokenCompact(tokens, format);
  return knownTurns < totalTurns
    ? m(message('usage.cacheCoverage', { value, known: knownTurns, total: totalTurns }))
    : value;
}

function PeriodFact({ label, rollup, index }: { label: string; rollup: UsageRollup; index: number }) {
  const m = useMessage();
  const format = useRuntimeFormat();
  const lowerBound = Boolean(rollup.hasPreCutoverTurns);
  const join = m(message('usage.listJoin', {}));
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col gap-[4px] px-[20px]',
        index % 2 === 1 && 'border-l border-border',
        index >= 2 && 'max-xl:border-t max-xl:border-border max-xl:pt-[16px]',
        index < 2 && 'max-xl:pb-[16px]',
        index > 0 && 'xl:border-l xl:border-border',
        index >= 2 && 'xl:border-t-0 xl:pt-0',
        index < 2 && 'xl:pb-0',
      )}
      data-usage-period-fact
    >
      <div className="text-meta text-text-muted">{label}</div>
      <div className="flex items-baseline gap-[6px]">
        <span className="text-[22px] font-semibold leading-[28px] tabular-nums text-text">
          {tokenCompact(rollup.tokensIn + rollup.tokensOut, format)}
        </span>
        <span className="text-row text-text-muted">{m(message('usage.tokens', {}))}</span>
      </div>
      <div className="text-row tabular-nums text-text-secondary [overflow-wrap:anywhere]">
        {[
          m(message('usage.inputValue', { input: tokenCompact(rollup.tokensIn, format) })),
          m(message('usage.outputValue', { output: tokenCompact(rollup.tokensOut, format) })),
        ].join(join)}
      </div>
      <div className="text-row tabular-nums text-text-secondary [overflow-wrap:anywhere]">
        {rollup.costKnown || unpricedTurnsOf(rollup) > 0
          ? m(message('usage.costValue', { cost: costDetail(rollup, lowerBound, m, format) }))
          : m(message('usage.costUnknown', {}))}
      </div>
      <div className="text-meta tabular-nums text-text-muted [overflow-wrap:anywhere]">
        {m(
          message('usage.cacheSummary', {
            read: cacheDetail(rollup.cacheReadTokens, rollup.cacheReadKnownTurns, rollup.turnCount, m, format),
            write: cacheDetail(rollup.cacheWriteTokens, rollup.cacheWriteKnownTurns, rollup.turnCount, m, format),
            n: rollup.turnCount,
          }),
        )}
      </div>
    </div>
  );
}

interface StackDatum {
  bucket: string;
  pre: boolean;
  total: number;
  segments: Array<{ key: string; color: string; value: number }>;
}

function useElementWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function topRoundedBar(x: number, y: number, width: number, height: number, radius: number): string {
  const r = Math.min(radius, height, width / 2);
  return `M${x},${y + height}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + height}Z`;
}

function StackedBars({
  data,
  metric,
  groupBy,
  granularity,
  seriesLabel,
  bucketTitle,
}: {
  data: StackDatum[];
  metric: Metric;
  groupBy: UsageGroupBy;
  granularity: UsageGranularity;
  seriesLabel: (key: string) => string;
  bucketTitle: (bucket: string) => string;
}) {
  const m = useMessage();
  const format = useRuntimeFormat();
  const [frameRef, measured] = useElementWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const width = measured > 0 ? measured : FALLBACK_WIDTH;
  const max = data.reduce((largest, datum) => Math.max(largest, datum.total), 0);
  const step = niceStep(max / TICKS);
  const top = step * TICKS;
  const plotHeight = PLOT_BOTTOM - PLOT_TOP;
  const plotRight = width;
  const slot = data.length > 0 ? (plotRight - PLOT_LEFT) / data.length : 0;
  const barWidth = Math.min(slot * 0.6, MAX_BAR_WIDTH);
  const labelEvery = Math.max(1, Math.ceil(data.length / (width < 640 ? 4 : 8)));
  const scale = (value: number) => (top > 0 ? (value / top) * plotHeight : 0);
  const hovered = hover === null ? null : (data[hover] ?? null);
  const tooltipLeft =
    hover === null
      ? 0
      : PLOT_LEFT + slot * hover + slot / 2 + 16 + TOOLTIP_WIDTH > width
        ? PLOT_LEFT + slot * hover + slot / 2 - 16 - TOOLTIP_WIDTH
        : PLOT_LEFT + slot * hover + slot / 2 + 16;

  return (
    <div ref={frameRef} className="relative" onMouseLeave={() => setHover(null)}>
      <svg
        width={width}
        height={CHART_HEIGHT}
        viewBox={`0 0 ${width} ${CHART_HEIGHT}`}
        className="block"
        role="img"
        aria-label={m(message(groupBy === 'model' ? 'usage.chartModel' : 'usage.chartChannel', {}))}
        data-usage-chart
      >
        <defs>
          <pattern
            id="usage-pre-collection"
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line x1="0" y1="0" x2="0" y2="5" stroke="var(--border-strong)" strokeWidth="1" />
          </pattern>
        </defs>
        {Array.from({ length: TICKS + 1 }, (_, index) => {
          const value = step * index;
          const y = PLOT_BOTTOM - scale(value);
          return (
            <g key={index}>
              <line
                x1={PLOT_LEFT}
                y1={y}
                x2={plotRight}
                y2={y}
                stroke={index === 0 ? 'var(--border-strong)' : 'var(--border)'}
              />
              <text x={PLOT_LEFT - 8} y={y + 4} textAnchor="end" fontSize="11" fill="var(--text-muted)">
                {metricText(value, metric, format)}
              </text>
            </g>
          );
        })}
        {data.map((datum, index) => {
          const x = PLOT_LEFT + slot * index + (slot - barWidth) / 2;
          const label = granularity === 'day' ? datum.bucket.slice(5) : datum.bucket;
          const showLabel = (data.length - 1 - index) % labelEvery === 0;
          const drawn = datum.segments.filter((segment) => scale(segment.value) > 0);
          let y = PLOT_BOTTOM;
          return (
            <g
              key={datum.bucket}
              data-usage-bucket={datum.bucket}
              role="img"
              aria-label={
                datum.pre
                  ? m(message('usage.preCollectionBucket', { bucket: datum.bucket }))
                  : [
                      bucketTitle(datum.bucket),
                      ...datum.segments.map(
                        (segment) =>
                          `${seriesLabel(segment.key)}: ${
                            metric === 'tokens' ? format.exact(segment.value) : format.cost(segment.value)
                          }`,
                      ),
                    ].join(', ')
              }
              onMouseEnter={() => setHover(index)}
            >
              <rect x={PLOT_LEFT + slot * index} y={PLOT_TOP} width={slot} height={plotHeight} fill="transparent" />
              {datum.pre ? (
                <rect
                  x={x}
                  y={PLOT_TOP}
                  width={barWidth}
                  height={plotHeight}
                  fill="url(#usage-pre-collection)"
                  opacity="0.6"
                />
              ) : (
                drawn.map((segment, drawnIndex) => {
                  const height = scale(segment.value);
                  y -= height;
                  return drawnIndex === drawn.length - 1 ? (
                    <path key={segment.key} d={topRoundedBar(x, y, barWidth, height, 4)} fill={segment.color} />
                  ) : (
                    <rect key={segment.key} x={x} y={y} width={barWidth} height={height} fill={segment.color} />
                  );
                })
              )}
              {showLabel ? (
                <text x={x + barWidth / 2} y={LABEL_Y} textAnchor="middle" fontSize="11" fill="var(--text-muted)">
                  {label}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      {hovered ? (
        <div
          role="tooltip"
          data-usage-tooltip
          className="pointer-events-none absolute top-[8px] z-10 flex flex-col gap-[6px] rounded-lg bg-surface px-[12px] py-[10px] shadow-[0_0_0_1px_var(--border),0_8px_24px_rgb(0_0_0/0.1)]"
          style={{ left: tooltipLeft, width: TOOLTIP_WIDTH }}
        >
          <div className="text-meta font-semibold text-text">{bucketTitle(hovered.bucket)}</div>
          {hovered.pre ? (
            <div className="text-meta text-text-muted">
              {m(message('usage.preCollectionBucket', { bucket: hovered.bucket }))}
            </div>
          ) : (
            hovered.segments.map((segment) => (
              <div key={segment.key} className="flex items-center gap-[8px] text-row">
                <span
                  aria-hidden
                  className="size-[8px] shrink-0 rounded-[2px]"
                  style={{ backgroundColor: segment.color }}
                />
                <span className="min-w-0 flex-1 truncate text-text">{seriesLabel(segment.key)}</span>
                <span className="shrink-0 tabular-nums text-text">
                  {metric === 'tokens' ? format.exact(segment.value) : format.cost(segment.value)}
                </span>
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

interface TableRowData extends UsageSeriesRow {
  value: number;
}

export default function UsagePage() {
  const m = useMessage();
  const locale = useLocale();
  const format = useRuntimeFormat();
  const {
    granularity,
    setGranularity,
    groupBy,
    setGroupBy,
    window,
    buckets,
    summary,
    series,
    loading,
    error,
    refresh,
  } = useUsageLens();
  const [metric, setMetric] = useState<Metric>('tokens');
  const [showAllRows, setShowAllRows] = useState(false);
  const [tableView, setTableView] = useState<TableView>('totals');
  const dimensionLabel = m(message(groupBy === 'model' ? 'usage.model' : 'usage.channel', {}));
  const metricLabel = m(message(metric === 'tokens' ? 'usage.tokens' : 'usage.cost', {}));
  const join = m(message('usage.listJoin', {}));

  const { bucketGroups, keyTotals, orderedGroups, otherGroupCount } = useMemo(() => {
    const byBucket = new Map<string, Map<string, UsageSeriesRow>>();
    for (const row of series) {
      let rows = byBucket.get(row.bucket);
      if (!rows) {
        rows = new Map();
        byBucket.set(row.bucket, rows);
      }
      rows.set(row.key, row);
    }
    const totals = aggregateUsageByKey(series);
    return {
      bucketGroups: byBucket,
      keyTotals: totals,
      orderedGroups: totals.slice(0, TOP_N).map((total) => total.key),
      otherGroupCount: Math.max(0, totals.length - TOP_N),
    };
  }, [series]);

  const seriesKeys = useMemo(
    () => (otherGroupCount > 0 ? [...orderedGroups, OTHER_KEY] : orderedGroups),
    [orderedGroups, otherGroupCount],
  );
  const seriesColor = (key: string, index: number) => (key === OTHER_KEY ? OTHER_COLOR : SERIES_COLORS[index]);
  const seriesLabel = (key: string) => (key === OTHER_KEY ? m(message('usage.other', {})) : key);

  const chartData: StackDatum[] = useMemo(
    () =>
      buckets.map((bucket) => {
        const rows = bucketGroups.get(bucket);
        const pre = !rows && isPreCollectionBucket(bucket);
        const segments = seriesKeys.map((key, index) => {
          let value = 0;
          if (rows) {
            if (key === OTHER_KEY) {
              for (const [group, row] of rows) if (!orderedGroups.includes(group)) value += rowValue(row, metric);
            } else {
              const row = rows.get(key);
              if (row) value = rowValue(row, metric);
            }
          }
          return { key, color: key === OTHER_KEY ? OTHER_COLOR : SERIES_COLORS[index], value };
        });
        return { bucket, pre, total: segments.reduce((sum, segment) => sum + segment.value, 0), segments };
      }),
    [buckets, bucketGroups, seriesKeys, orderedGroups, metric],
  );

  const legendEntries = seriesKeys.map((key, index) => {
    const total =
      key === OTHER_KEY
        ? sumUsageTotals(OTHER_KEY, keyTotals.slice(TOP_N))
        : (keyTotals.find((entry) => entry.key === key) as UsageKeyTotal);
    return { key, color: seriesColor(key, index), total };
  });

  function legendValue(total: UsageKeyTotal): string {
    if (metric === 'tokens') return metricText(total.tokensIn + total.tokensOut, metric, format);
    return costWithUnpriced(total, total.unpricedTurns, m, format) ?? format.cost(null);
  }

  const legend: LegendItem[] = legendEntries.map((entry) => {
    const folded =
      entry.key === OTHER_KEY
        ? m(message(groupBy === 'model' ? 'usage.otherModels' : 'usage.otherChannels', { n: otherGroupCount }))
        : '';
    return {
      key: entry.key,
      label: entry.key === OTHER_KEY ? `${seriesLabel(entry.key)}${/^\(/.test(folded) ? ' ' : ''}${folded}` : entry.key,
      detail: legendValue(entry.total),
      color: entry.color,
    };
  });

  const totalRows = useMemo(
    () =>
      [...keyTotals].sort(
        (a, b) => rowValue(b, metric) - rowValue(a, metric) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
      ),
    [keyTotals, metric],
  );
  const grandTotal = useMemo(() => sumUsageTotals('', keyTotals), [keyTotals]);

  const tableRows: TableRowData[] = useMemo(() => {
    const rows = series.map((row) => ({ ...row, value: rowValue(row, metric) }));
    rows.sort((a, b) => (a.bucket === b.bucket ? b.value - a.value : a.bucket < b.bucket ? 1 : -1));
    return rows;
  }, [series, metric]);
  const visibleRows = showAllRows ? tableRows : tableRows.slice(0, DEFAULT_ROWS);
  const hiddenRows = tableRows.slice(visibleRows.length);

  const bucketTotals = useMemo(() => {
    const totals = new Map<string, { count: number; value: number }>();
    for (const row of tableRows) {
      const entry = totals.get(row.bucket) ?? { count: 0, value: 0 };
      entry.count += 1;
      entry.value += row.value;
      totals.set(row.bucket, entry);
    }
    return totals;
  }, [tableRows]);

  function bucketLabel(bucket: string): string {
    return granularity === 'day' ? bucket.slice(5) : bucket;
  }

  function bucketTitle(bucket: string): string {
    return granularity === 'day'
      ? new Date(`${bucket}T12:00:00+08:00`).toLocaleDateString(locale, {
          month: 'long',
          day: 'numeric',
          timeZone: 'Asia/Shanghai',
        })
      : bucket;
  }

  function countText(n: number): string {
    return m(message(groupBy === 'model' ? 'usage.bandCountModel' : 'usage.bandCountGroup', { n }));
  }

  function bandSummary(bucket: string): string {
    const totals = bucketTotals.get(bucket) ?? { count: 0, value: 0 };
    const parts: string[] = [];
    if (granularity === 'day') {
      parts.push(
        bucket === window.to
          ? m(message('usage.bandToday', {}))
          : new Date(`${bucket}T12:00:00+08:00`).toLocaleDateString(locale, {
              weekday: 'short',
              timeZone: 'Asia/Shanghai',
            }),
      );
    }
    parts.push(countText(totals.count));
    parts.push(
      metric === 'tokens'
        ? m(message('usage.tokenValue', { value: tokenCompact(totals.value, format) }))
        : format.cost(totals.value),
    );
    return parts.join(join);
  }

  function footerText(): string | null {
    if (hiddenRows.length === 0) return null;
    const lastVisibleBucket = visibleRows[visibleRows.length - 1]?.bucket;
    const restInBucket = hiddenRows.filter((row) => row.bucket === lastVisibleBucket).length;
    const earlierBuckets = new Set(
      hiddenRows.filter((row) => row.bucket !== lastVisibleBucket).map((row) => row.bucket),
    ).size;
    const inBucket =
      restInBucket > 0 && lastVisibleBucket
        ? m(
            message('usage.moreRows.inBucket', {
              bucket: bucketLabel(lastVisibleBucket),
              count: countText(restInBucket),
            }),
          )
        : null;
    const span =
      earlierBuckets > 0
        ? m(message(granularity === 'day' ? 'usage.span.days' : 'usage.span.months', { n: earlierBuckets }))
        : '';
    if (inBucket && span) {
      const earlier = m(message('usage.moreRows.earlier', { span }));
      return m(message('usage.moreRows.both', { inBucket, earlier, rows: hiddenRows.length }));
    }
    return inBucket
      ? m(message('usage.moreRows.onlyInBucket', { inBucket, rows: hiddenRows.length }))
      : m(message('usage.moreRows.onlyEarlier', { span, rows: hiddenRows.length }));
  }

  function rowData(row: UsageSeriesRow | UsageKeyTotal): Record<`data-${string}`, string> {
    const unpriced = unpricedTurnsOf(row);
    return {
      'data-dimension': groupBy,
      'data-key': row.key,
      ...(row.key ? (groupBy === 'model' ? { 'data-model': row.key } : { 'data-group': row.key }) : {}),
      'data-tokens-in': String(row.tokensIn),
      'data-tokens-out': String(row.tokensOut),
      'data-cache-read-tokens': String(row.cacheReadTokens),
      'data-cache-write-tokens': String(row.cacheWriteTokens),
      'data-cache-read-known-turns': String(row.cacheReadKnownTurns),
      'data-cache-write-known-turns': String(row.cacheWriteKnownTurns),
      'data-cost-usd': String(row.costUsd),
      'data-cost-known-turns': String(row.costKnownTurns),
      'data-unpriced-turns': String(unpriced),
      'data-turns': String(row.turns),
      'data-cost-estimated': row.estimatedCostUsd > 0 ? 'true' : 'false',
    };
  }

  function keyCell(key: string) {
    return groupBy === 'agent_group' ? (
      <Link to={groupPath(key)} className={textLinkClass('row')}>
        {key}
      </Link>
    ) : (
      <span className="text-text">{key}</span>
    );
  }

  function numberCells(row: UsageSeriesRow | UsageKeyTotal, strong = false) {
    const cacheReadUnknown = row.cacheReadKnownTurns === 0;
    const cacheWriteUnknown = row.cacheWriteKnownTurns === 0;
    const unpriced = unpricedTurnsOf(row);
    const costText = costWithUnpriced(row, unpriced, m, format);
    const weight = strong ? 'font-semibold' : undefined;
    return (
      <>
        <TableCell width={128} align="right" kind="number" className={cn('max-lg:hidden', weight)}>
          {format.exact(row.tokensIn)}
        </TableCell>
        <TableCell width={112} align="right" kind="number" className={cn('max-lg:hidden', weight)}>
          {format.exact(row.tokensOut)}
        </TableCell>
        <TableCell
          width={128}
          align="right"
          kind="number"
          className={cn('max-lg:hidden', weight, cacheReadUnknown && 'text-text-muted')}
        >
          <span
            title={
              row.cacheReadKnownTurns < row.turns
                ? m(message('usage.cacheReadPartial', { known: row.cacheReadKnownTurns, total: row.turns }))
                : m(message('usage.cacheReadSubset', {}))
            }
          >
            {cacheReadUnknown ? NO_VALUE : format.exact(row.cacheReadTokens)}
            {!cacheReadUnknown && row.cacheReadKnownTurns < row.turns ? PARTIAL_MARK : null}
          </span>
        </TableCell>
        <TableCell
          width={112}
          align="right"
          kind="number"
          className={cn('max-lg:hidden', weight, cacheWriteUnknown && 'text-text-muted')}
        >
          <span
            title={
              row.cacheWriteKnownTurns < row.turns
                ? m(message('usage.cacheWritePartial', { known: row.cacheWriteKnownTurns, total: row.turns }))
                : m(message('usage.cacheWriteSubset', {}))
            }
          >
            {cacheWriteUnknown ? NO_VALUE : format.exact(row.cacheWriteTokens)}
            {!cacheWriteUnknown && row.cacheWriteKnownTurns < row.turns ? PARTIAL_MARK : null}
          </span>
        </TableCell>
        <TableCell
          width={112}
          align="right"
          kind="number"
          className={cn('max-lg:hidden', weight, row.costKnownTurns === 0 && 'text-text-muted')}
        >
          <span
            title={
              row.estimatedCostUsd > 0
                ? m(message('usage.estimatedAmount', { amount: format.cost(row.estimatedCostUsd) }))
                : undefined
            }
          >
            {costText ?? format.cost(null)}
          </span>
        </TableCell>
        <TableCell
          width={72}
          align="right"
          kind="number"
          className={cn('max-lg:hidden', !strong && 'text-text-muted', weight)}
        >
          {format.number(row.turns)}
        </TableCell>
      </>
    );
  }

  function narrowRow(row: UsageSeriesRow | UsageKeyTotal, name: ReactNode, strong = false) {
    const unpriced = unpricedTurnsOf(row);
    const costText = costWithUnpriced(row, unpriced, m, format);
    const headline =
      metric === 'tokens' ? tokenCompact(row.tokensIn + row.tokensOut, format) : (costText ?? format.cost(null));
    return (
      <div className="flex min-w-0 flex-1 flex-col gap-[2px] lg:hidden">
        <div className="flex items-baseline gap-[12px]">
          <span className={cn('min-w-0 flex-1 [overflow-wrap:anywhere]', strong && 'font-semibold')}>{name}</span>
          <span className={cn('shrink-0 tabular-nums', strong && 'font-semibold')}>{headline}</span>
        </div>
        {strong ? null : (
          <div className="text-meta tabular-nums text-text-muted [overflow-wrap:anywhere]">
            {[
              m(message('usage.inputValue', { input: tokenCompact(row.tokensIn, format) })),
              m(message('usage.outputValue', { output: tokenCompact(row.tokensOut, format) })),
              ...(metric === 'tokens' ? [costText ?? format.cost(null)] : []),
              m(message('usage.turnCount', { n: row.turns })),
            ].join(join)}
          </div>
        )}
      </div>
    );
  }

  const anyEstimated = tableRows.some((row) => row.estimatedCostUsd > 0);
  const anyPartial = tableRows.some(
    (row) => row.cacheReadKnownTurns < row.turns || row.cacheWriteKnownTurns < row.turns,
  );

  const embed = useMemo(
    () =>
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        granularity,
        groupBy,
        window,
        collectionStart: USAGE_COLLECTION_START,
        summary,
        series,
      }).replace(/</g, '\\u003c'),
    [granularity, groupBy, window, summary, series],
  );

  const chartTitle = m(
    message(
      groupBy === 'model'
        ? granularity === 'day'
          ? 'usage.modelDay'
          : 'usage.modelMonth'
        : granularity === 'day'
          ? 'usage.channelDay'
          : 'usage.channelMonth',
      {},
    ),
  );
  const chartTotal = chartData.reduce((sum, datum) => sum + datum.total, 0);
  const chartSummary = m(
    message('usage.chartSummary', {
      metric: metricLabel,
      from: granularity === 'day' ? window.from.slice(5) : window.from.slice(0, 7),
      to: granularity === 'day' ? window.to.slice(5) : window.to.slice(0, 7),
      total: metricText(chartTotal, metric, format),
    }),
  );
  const footer = footerText();
  const preCollection = chartData.some((datum) => datum.pre);

  return (
    <PageScaffold data-lens="usage" className="min-h-0 overflow-auto">
      <PageHeader
        eyebrow={m(message('shell.nav.ops', {}))}
        title={m(message('usage.title', {}))}
        actions={
          <Button
            onClick={() => void refresh()}
            disabled={loading}
            aria-busy={loading}
            className={loading ? 'cursor-wait' : undefined}
          >
            <RefreshCw size={14} aria-hidden />
            {m(message('usage.refresh', {}))}
          </Button>
        }
      >
        <div className="flex flex-wrap items-center gap-[8px]">
          <FilterSelect
            label={m(message('usage.dimension', {}))}
            value={groupBy}
            options={[
              { value: 'agent_group', label: m(message('usage.byGroup', {})) },
              { value: 'model', label: m(message('usage.byModel', {})) },
            ]}
            onChange={(next) => {
              setShowAllRows(false);
              setGroupBy(next);
            }}
          />
          <FilterSelect
            label={m(message('usage.metric', {}))}
            value={metric}
            options={[
              { value: 'tokens', label: m(message('usage.tokens', {})) },
              { value: 'cost', label: m(message('usage.cost', {})) },
            ]}
            onChange={setMetric}
          />
          <span className="pl-[4px] text-meta text-text-muted">
            {m(message(granularity === 'day' ? 'usage.day' : 'usage.byMonth', {}))}
          </span>
        </div>
      </PageHeader>
      <PageBody className="flex flex-col gap-[24px] overflow-visible">
        {error ? <InlineNotice tone="error">{m(error.message)}</InlineNotice> : null}
        {loading && !summary ? (
          <p className="py-[24px] text-row text-text-muted">{m(message('usage.loading', {}))}</p>
        ) : error && !summary ? null : (
          <>
            {summary ? (
              <section className="flex flex-col gap-[8px]" data-usage-period-facts>
                <div className="grid grid-cols-2 rounded-md border border-border bg-surface py-[16px] xl:grid-cols-4">
                  <PeriodFact label={m(message('usage.today', {}))} rollup={summary.today} index={0} />
                  <PeriodFact label={m(message('usage.week', {}))} rollup={summary.last7d} index={1} />
                  <PeriodFact label={m(message('usage.month', {}))} rollup={summary.thisMonth} index={2} />
                  <PeriodFact
                    label={m(message('usage.totalSince', { date: USAGE_COLLECTION_START }))}
                    rollup={summary.allTime}
                    index={3}
                  />
                </div>
                {summary.hasPreCutoverTurns && summary.usageAccountingCutoverAt ? (
                  <p className="text-meta text-text-secondary [overflow-wrap:anywhere]">
                    {m(message('usage.cutover', { at: format.shanghai(summary.usageAccountingCutoverAt) }))}
                  </p>
                ) : null}
              </section>
            ) : null}

            <ChartFrame
              data-usage-chart-section
              title={chartTitle}
              summary={chartSummary}
              range={
                <div role="group" aria-label={m(message('usage.granularity', {}))}>
                  <Segment
                    size="sm"
                    value={granularity}
                    options={[
                      { value: 'day', label: m(message('usage.segmentDay', {})) },
                      { value: 'month', label: m(message('usage.segmentMonth', {})) },
                    ]}
                    onChange={(next) => {
                      setShowAllRows(false);
                      setGranularity(next);
                    }}
                  />
                </div>
              }
              legend={series.length === 0 ? undefined : legend}
              footnote={series.length > 0 && preCollection ? m(message('usage.preCollectionNote', {})) : undefined}
            >
              {series.length === 0 ? (
                <p className="py-[32px] text-center text-row text-text-muted">{m(message('usage.emptyWindow', {}))}</p>
              ) : (
                <StackedBars
                  data={chartData}
                  metric={metric}
                  groupBy={groupBy}
                  granularity={granularity}
                  seriesLabel={seriesLabel}
                  bucketTitle={bucketTitle}
                />
              )}
            </ChartFrame>

            <section className="flex flex-col gap-[10px]" data-usage-table-section>
              <div className="flex flex-wrap items-center gap-[8px]">
                <div className="flex min-w-0 flex-1 items-baseline gap-[8px]">
                  <h2 className="text-h2 text-text">{m(message('usage.detail', {}))}</h2>
                  <span className="text-row tabular-nums text-text-muted">{countText(keyTotals.length)}</span>
                </div>
                <div role="group" aria-label={m(message('usage.tableView', {}))}>
                  <Segment
                    size="sm"
                    value={tableView}
                    options={[
                      { value: 'totals', label: m(message('usage.viewTotals', {})) },
                      {
                        value: 'buckets',
                        label: m(message(granularity === 'day' ? 'usage.viewDays' : 'usage.viewMonths', {})),
                      },
                    ]}
                    onChange={(next) => {
                      setShowAllRows(false);
                      setTableView(next);
                    }}
                  />
                </div>
              </div>
              {tableRows.length === 0 ? (
                <p className="rounded-md border border-border bg-surface px-[16px] py-[20px] text-row text-text-muted">
                  {m(message('usage.emptyDetail', {}))}
                </p>
              ) : (
                <Table data-usage-table-view={tableView}>
                  <TableHead className="max-lg:hidden">
                    <TableCell head>{dimensionLabel}</TableCell>
                    <TableCell head width={128} align="right">
                      {m(message('usage.input', {}))}
                    </TableCell>
                    <TableCell head width={112} align="right">
                      {m(message('usage.output', {}))}
                    </TableCell>
                    <TableCell head width={128} align="right">
                      {m(message('usage.cacheRead', {}))}
                    </TableCell>
                    <TableCell head width={112} align="right">
                      {m(message('usage.cacheWrite', {}))}
                    </TableCell>
                    <TableCell head width={112} align="right">
                      {m(message('usage.apiAmount', {}))}
                    </TableCell>
                    <TableCell head width={72} align="right">
                      {m(message('usage.turns', {}))}
                    </TableCell>
                  </TableHead>
                  {tableView === 'totals' ? (
                    <>
                      {totalRows.map((row) => (
                        <TableRow
                          key={row.key}
                          data-usage-total-row=""
                          data-from={window.from}
                          data-to={window.to}
                          {...rowData(row)}
                        >
                          <TableCell className="max-lg:hidden">{keyCell(row.key)}</TableCell>
                          {numberCells(row)}
                          {narrowRow(row, keyCell(row.key))}
                        </TableRow>
                      ))}
                      <TableRow className="bg-inset" data-usage-grand-total="" {...rowData(grandTotal)}>
                        <TableCell className="max-lg:hidden font-semibold">
                          {m(message('usage.totalRow', {}))}
                        </TableCell>
                        {numberCells(grandTotal, true)}
                        {narrowRow(grandTotal, m(message('usage.totalRow', {})), true)}
                      </TableRow>
                    </>
                  ) : (
                    <>
                      {visibleRows.flatMap((row, index) => {
                        const startsBucket = index === 0 || visibleRows[index - 1].bucket !== row.bucket;
                        const cells = [];
                        if (startsBucket) {
                          cells.push(
                            <div
                              key={`band:${row.bucket}`}
                              role="row"
                              className="mt-[2px] flex items-baseline gap-[8px] rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[12px] py-[7px] text-meta font-semibold first:mt-0"
                              data-usage-band={row.bucket}
                            >
                              <span className="tabular-nums text-text">{bucketLabel(row.bucket)}</span>
                              <span className="font-normal text-text-secondary">{bandSummary(row.bucket)}</span>
                            </div>,
                          );
                        }
                        cells.push(
                          <TableRow
                            key={`${row.bucket}::${row.key}`}
                            data-usage-row=""
                            data-bucket={row.bucket}
                            {...rowData(row)}
                          >
                            <TableCell className="max-lg:hidden">{keyCell(row.key)}</TableCell>
                            {numberCells(row)}
                            {narrowRow(row, keyCell(row.key))}
                          </TableRow>,
                        );
                        return cells;
                      })}
                      {footer ? (
                        <div role="row" className="px-[12px] py-[10px]">
                          <button
                            type="button"
                            onClick={() => setShowAllRows(true)}
                            className={textLinkClass('action', 'text-left text-meta')}
                          >
                            {footer}
                          </button>
                        </div>
                      ) : null}
                    </>
                  )}
                </Table>
              )}
              {anyEstimated || anyPartial ? (
                <div className="flex flex-col gap-[2px] text-meta text-text-muted">
                  {anyEstimated ? <p>{m(message('usage.estimatedNote', {}))}</p> : null}
                  {anyPartial ? <p className="max-lg:hidden">{m(message('usage.partialNote', {}))}</p> : null}
                </div>
              ) : null}
            </section>
          </>
        )}
      </PageBody>

      <script
        id="nanoclaw-usage-snapshot"
        type="application/json"
        data-granularity={granularity}
        data-group-by={groupBy}
        dangerouslySetInnerHTML={{ __html: embed }}
      />
    </PageScaffold>
  );
}
