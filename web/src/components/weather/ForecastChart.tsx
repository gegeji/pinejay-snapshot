import { useMemo, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';

import { weatherKindFromWmo } from '../../../../src/extensions/weather-alerts/assets/visuals.mjs';
import { message } from '../../../../src/shared/i18n/messages';
import { localParts } from '../../../../src/shared/contracts/shared/weather-outlook';
import type { WeatherAir, WeatherForecast, WeatherReading } from '../../../../src/shared/contracts/shared/weather-wire';
import { useMessage } from '../../i18n';
import { useElementWidth } from '../../hooks/useElementWidth';
import { AirBadge } from './AirBadge';
import { WeatherIcon } from './WeatherIcon';
import { conditionWord, mmText, momentText, percentText, stepLabel, temp } from './weatherCopy';
import { stepAtHour } from './weatherModel';

export const CHART_HOURS = 48;
const PAD_LEFT = 52;
const PAD_RIGHT = 4;
const ICON_ROW = 24;
const PLOT_GAP = 22;
const TEMP_TOP = ICON_ROW + 6;
const TEMP_HEIGHT = 60;
const CHANCE_TOP = TEMP_TOP + TEMP_HEIGHT + PLOT_GAP;
const CHANCE_HEIGHT = 48;
const RAIN_TOP = CHANCE_TOP + CHANCE_HEIGHT + PLOT_GAP;
const RAIN_HEIGHT = 30;
const AXIS_Y = RAIN_TOP + RAIN_HEIGHT + 16;
const HEIGHT = AXIS_Y + 6;
const MARK_PADDING = 8;
const MIN_LABEL_GAP = 16;

export function smoothPath(points: ReadonlyArray<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  let d = `M${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] ?? points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] ?? p2;
    const low = Math.min(p1.y, p2.y);
    const high = Math.max(p1.y, p2.y);
    const clamp = (y: number) => Math.min(high, Math.max(low, y));
    const c1 = { x: p1.x + (p2.x - p0.x) / 6, y: clamp(p1.y + (p2.y - p0.y) / 6) };
    const c2 = { x: p2.x - (p3.x - p1.x) / 6, y: clamp(p2.y - (p3.y - p1.y) / 6) };
    d += `C${c1.x.toFixed(1)},${c1.y.toFixed(1)} ${c2.x.toFixed(1)},${c2.y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
  }
  return d;
}

export function temperatureDomain(values: readonly number[]): { min: number; max: number; ticks: number[] } {
  const low = Math.min(...values);
  const high = Math.max(...values);
  const min = Math.floor(low / 5) * 5;
  const max = Math.max(Math.ceil(high / 5) * 5, min + 10);
  const ticks: number[] = [];
  for (let v = min; v <= max; v += 5) ticks.push(v);
  return { min, max, ticks };
}

function textWidth(text: string): number {
  return [...text].reduce((w, c) => w + (/[⺀-￿]/.test(c) ? 11 : 6), 0);
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <span className="flex shrink-0 items-center gap-[4px] text-[13px] leading-[18px] text-text-secondary">
      {label}
      <span className="font-semibold tabular-nums text-text">{value}</span>
    </span>
  );
}

export function ForecastChart({
  forecast,
  placeId,
  placeName,
  current,
  timeZone,
  air,
  selectedHour,
  onSelectHour,
  narrow,
  label,
}: {
  forecast: WeatherForecast;
  placeId: string;
  placeName: string | null;
  current: WeatherReading | null;
  timeZone: string;
  air: WeatherAir | null;
  selectedHour: number;
  onSelectHour: (hour: number) => void;
  narrow: boolean;
  label: string;
}) {
  const m = useMessage();
  const [ref, width] = useElementWidth(narrow ? 320 : 840);
  const [hover, setHover] = useState<number | null>(null);
  const series = forecast.places[placeId];
  const plotWidth = Math.max(width - PAD_LEFT - PAD_RIGHT, 1);
  const stepX = plotWidth / CHART_HOURS;
  const xOf = (index: number) => PAD_LEFT + index * stepX;
  const right = width - PAD_RIGHT;

  const model = useMemo(() => {
    if (!series) return null;
    const values = series.temperatureC.slice(0, CHART_HOURS + 1);
    const known = values.filter((v): v is number => v !== null && Number.isFinite(v));
    if (known.length < 2) return null;
    return { values, domain: temperatureDomain(known) };
  }, [series]);
  if (!series || !model) return null;

  const { values, domain } = model;
  const yOf = (value: number) => TEMP_TOP + (1 - (value - domain.min) / (domain.max - domain.min)) * TEMP_HEIGHT;
  const rain = series.precipitationMm;
  const chance = series.precipitationProbability;
  const rainTop = rain ? Math.max(1, Math.ceil(Math.max(0, ...rain.slice(1, CHART_HOURS + 1).map((v) => v ?? 0)))) : 1;
  const points = values
    .map((value, index) => (value === null ? null : { x: xOf(index), y: yOf(value) }))
    .filter((p): p is { x: number; y: number } => p !== null);
  const line = smoothPath(points);
  const startMs = Date.parse(forecast.hours[0]);
  const stepOf = (index: number) => stepAtHour(startMs, timeZone, index);

  const iconEvery = stepX * 3 >= 30 ? 3 : 6;
  const icons = values
    .map((_, index) => ({ index, hour: localParts(startMs + index * 3_600_000, timeZone).hour }))
    .filter(({ index, hour }) => index > 0 && hour % iconEvery === 0 && xOf(index) + 12 <= width);

  const markText =
    stepOf(selectedHour).at === null
      ? m(message('weatherPanel.now', {}))
      : momentText(m, stepOf(selectedHour).dayOffset, stepOf(selectedHour).localHour);
  const markWidth = textWidth(markText) + MARK_PADDING * 2;
  const markX = Math.min(right - markWidth / 2, Math.max(PAD_LEFT + markWidth / 2, xOf(selectedHour)));
  const ticks: Array<{ index: number; text: string }> = [];
  let lastEnd = Number.NEGATIVE_INFINITY;
  for (let index = 0; index <= CHART_HOURS; index++) {
    const step = stepOf(index);
    if (index > 0 && step.localHour % 6 !== 0) continue;
    const text = stepLabel(m, step);
    const half = textWidth(text) / 2;
    const left = index === 0 ? xOf(0) : xOf(index) - half;
    const end = index === 0 ? xOf(0) + half * 2 : xOf(index) + half;
    if (left < lastEnd + 6 || end > width) continue;
    if (left < markX + markWidth / 2 + 4 && end > markX - markWidth / 2 - 4) continue;
    ticks.push({ index, text });
    lastEnd = end;
  }
  const tempEvery = Math.ceil(MIN_LABEL_GAP / (TEMP_HEIGHT / (domain.ticks.length - 1)));

  const shown = hover ?? selectedHour;
  const step = stepOf(shown);
  const reading =
    step.at === null && current
      ? current
      : { temperatureC: values[shown] ?? null, code: series.code[shown] ?? null, isDay: series.isDay[shown] ?? true };
  const shownKind = weatherKindFromWmo(reading.code, reading.isDay ?? true);
  const endingHour = localParts(startMs + step.chanceIndex * 3_600_000, timeZone).hour;
  const range = { from: String((endingHour + 23) % 24), to: String(endingHour === 0 ? 24 : endingHour) };
  const shownRain = rain?.[step.chanceIndex];
  const shownChance = chance?.[step.chanceIndex];
  const shownAqi = step.at === null ? air?.current.usAqi : air?.hourly.usAqi[shown];

  const hourAt = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return Math.min(CHART_HOURS, Math.max(0, Math.round((event.clientX - box.left - PAD_LEFT) / stepX)));
  };
  const select = (hour: number) => {
    setHover(null);
    onSelectHour(hour);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.buttons === 1) select(hourAt(event));
    else setHover(hourAt(event));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next =
      event.key === 'ArrowRight'
        ? selectedHour + 1
        : event.key === 'ArrowLeft'
          ? selectedHour - 1
          : event.key === 'Home'
            ? 0
            : null;
    if (next === null) return;
    event.preventDefault();
    select(Math.min(CHART_HOURS, Math.max(0, next)));
  };

  const textClass = 'fill-text-muted text-[11px]';
  const nameClass = 'fill-text text-[11px]';
  const edge = (y: number) => <line x1={PAD_LEFT} x2={right} y1={y} y2={y} stroke="var(--chart-lane-edge)" />;
  const grid = (y: number) => <line x1={PAD_LEFT} x2={right} y1={y} y2={y} stroke="var(--color-border)" />;
  const scale = (y: number, text: string) => (
    <text x={PAD_LEFT - 6} y={y + 4} textAnchor="end" className={textClass}>
      {text}
    </text>
  );
  return (
    <div className="flex flex-col gap-[6px]">
      <div
        role="status"
        className="flex min-h-[24px] flex-wrap items-center gap-x-[16px] gap-y-[2px]"
        data-chart-reading
      >
        <span className="flex shrink-0 gap-[6px] text-[15px] font-semibold leading-[20px] text-text">
          {placeName ? <span>{placeName}</span> : null}
          <span>
            {step.at === null ? m(message('weatherPanel.now', {})) : momentText(m, step.dayOffset, step.localHour)}
          </span>
        </span>
        {reading.code === null ? null : (
          <span className="flex shrink-0 items-center gap-[4px] text-[13px] leading-[18px] text-text">
            <WeatherIcon kind={shownKind} size={22} />
            {conditionWord(m, shownKind)}
          </span>
        )}
        {reading.temperatureC === null ? null : (
          <Fact label={m(message('weatherPanel.temperatureAxis', {}))} value={temp(reading.temperatureC)} />
        )}
        {shownChance === null || shownChance === undefined ? null : (
          <Fact label={m(message('weatherPanel.readout.chance', range))} value={`${percentText(shownChance)}%`} />
        )}
        {shownRain === null || shownRain === undefined ? null : (
          <Fact label={m(message('weatherPanel.readout.rain', range))} value={`${mmText(shownRain)} mm`} />
        )}
        {shownAqi === null || shownAqi === undefined ? null : (
          <Fact
            label={m(message('weatherPanel.readout.aqi', {}))}
            value={
              <span className="flex items-center gap-[4px]">
                {Math.round(shownAqi)}
                <AirBadge aqi={shownAqi} size={16} />
              </span>
            }
          />
        )}
      </div>
      <div
        ref={ref}
        role="slider"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={CHART_HOURS}
        aria-valuenow={selectedHour}
        aria-valuetext={markText}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onClick={(event) => select(hourAt(event as unknown as PointerEvent<HTMLDivElement>))}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHover(null)}
        className="focus-ring relative w-full cursor-pointer outline-none"
        style={{ height: HEIGHT, touchAction: 'pan-y' }}
        data-forecast-chart
      >
        <div className="pointer-events-none absolute inset-x-0 top-0" style={{ height: ICON_ROW }}>
          {icons.map(({ index }) => (
            <span key={index} className="absolute top-[2px]" style={{ left: xOf(index) - 11 }}>
              <WeatherIcon kind={weatherKindFromWmo(series.code[index], series.isDay[index] ?? true)} size={22} />
            </span>
          ))}
        </div>
        <svg width={width} height={HEIGHT} className="absolute left-0 top-0 block" aria-hidden>
          <g data-plot="temperature">
            {domain.ticks.map((tick, index) => {
              const outer = index === 0 || index === domain.ticks.length - 1;
              return (
                <g key={tick}>
                  {outer ? edge(yOf(tick)) : grid(yOf(tick))}
                  {(domain.ticks.length - 1 - index) % tempEvery === 0 ? scale(yOf(tick), `${tick}°`) : null}
                </g>
              );
            })}
            <text x={PAD_LEFT + 6} y={TEMP_TOP + 13} className={nameClass}>
              {m(message('weatherPanel.temperatureAxis', {}))}
            </text>
            <path d={line} fill="none" stroke="var(--color-chart-3)" strokeWidth={2} strokeLinecap="round" />
          </g>
          {chance ? (
            <g data-plot="chance">
              {edge(CHANCE_TOP)}
              {grid(CHANCE_TOP + CHANCE_HEIGHT / 2)}
              {edge(CHANCE_TOP + CHANCE_HEIGHT)}
              {scale(CHANCE_TOP, '100%')}
              {scale(CHANCE_TOP + CHANCE_HEIGHT / 2, '50%')}
              {scale(CHANCE_TOP + CHANCE_HEIGHT, '0%')}
              {chance
                .slice(1, CHART_HOURS + 1)
                .map((value, offset) =>
                  value === null ? null : (
                    <rect
                      key={offset}
                      x={xOf(offset)}
                      y={CHANCE_TOP + CHANCE_HEIGHT * (1 - Math.min(100, Math.max(0, value)) / 100)}
                      width={stepX + 0.5}
                      height={(CHANCE_HEIGHT * Math.min(100, Math.max(0, value))) / 100}
                      fill="var(--color-chart-1)"
                      fillOpacity={0.4}
                    />
                  ),
                )}
              <text x={PAD_LEFT + 6} y={CHANCE_TOP + 13} className={nameClass}>
                {m(message('weatherPanel.chanceAxis', {}))}
              </text>
            </g>
          ) : null}
          {rain ? (
            <g data-plot="rain">
              {edge(RAIN_TOP)}
              {edge(RAIN_TOP + RAIN_HEIGHT)}
              {scale(RAIN_TOP, `${rainTop} mm`)}
              {scale(RAIN_TOP + RAIN_HEIGHT, '0 mm')}
              {rain.slice(1, CHART_HOURS + 1).map((value, offset) => {
                const index = offset + 1;
                if (value === null || value <= 0) return null;
                const h = Math.max(1.5, (Math.min(value, rainTop) / rainTop) * RAIN_HEIGHT);
                return (
                  <rect
                    key={index}
                    x={xOf(index - 1) + 1}
                    y={RAIN_TOP + RAIN_HEIGHT - h}
                    width={Math.max(stepX - 2, 1)}
                    height={h}
                    rx={1.5}
                    fill="var(--color-chart-1)"
                  />
                );
              })}
              <text x={PAD_LEFT + 6} y={RAIN_TOP + 11} className={nameClass}>
                {m(message('weatherPanel.rainAxis', {}))}
              </text>
            </g>
          ) : null}
          {ticks.map((tick) => (
            <text
              key={tick.index}
              x={xOf(tick.index)}
              y={AXIS_Y}
              textAnchor={tick.index === 0 ? 'start' : 'middle'}
              className={textClass}
            >
              {tick.text}
            </text>
          ))}
          {hover !== null ? (
            <line
              x1={xOf(hover)}
              x2={xOf(hover)}
              y1={ICON_ROW}
              y2={RAIN_TOP + RAIN_HEIGHT}
              stroke="var(--color-text-muted)"
            />
          ) : null}
          <line
            data-selected-hour={selectedHour}
            x1={xOf(selectedHour)}
            x2={xOf(selectedHour)}
            y1={ICON_ROW}
            y2={RAIN_TOP + RAIN_HEIGHT}
            stroke="var(--color-accent)"
            strokeWidth={1.5}
          />
          {values[selectedHour] !== null && values[selectedHour] !== undefined ? (
            <circle cx={xOf(selectedHour)} cy={yOf(values[selectedHour] as number)} r={4} fill="var(--color-accent)" />
          ) : null}
          <rect
            x={markX - markWidth / 2}
            y={AXIS_Y - 13}
            width={markWidth}
            height={18}
            rx={6}
            fill="var(--color-item-current)"
          />
          <text x={markX} y={AXIS_Y} textAnchor="middle" className="fill-text text-[11px] font-semibold">
            {markText}
          </text>
        </svg>
      </div>
    </div>
  );
}
