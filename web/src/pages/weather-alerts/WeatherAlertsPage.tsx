import { lazy, Suspense, useMemo, useState } from 'react';
import { useTheme } from 'next-themes';

import { message } from '../../../../src/shared/i18n/messages';
import { AirPanel } from '../../components/weather/AirPanel';
import { ConclusionBlock } from '../../components/weather/ConclusionBlock';
import { SourcesDisclosure } from '../../components/weather/SourcesDisclosure';
import { ForecastChart } from '../../components/weather/ForecastChart';
import { PlaceHeading, PlaceTabs } from '../../components/weather/PlaceTabs';
import { WarningsPanel } from '../../components/weather/WarningsPanel';
import { WeekTable } from '../../components/weather/WeekTable';
import { weatherKindMessage } from '../../components/weather/WeatherIcon';
import { groupMarkers, placeBounds, stepAtHour } from '../../components/weather/weatherModel';
import {
  InlineNotice,
  PageBody,
  PageHeader,
  PageScaffold,
  useIsNarrow,
  useMatchMedia,
} from '../../components/ui/PageScaffold';
import { cn } from '../../lib/cn';
import {
  useWeatherForecasts,
  useWeatherHistory,
  useWeatherOutlooks,
  useWeatherOverview,
  retryWeatherReads,
} from '../../hooks/useWeatherPanel';
import { DataFreshness } from '../../components/ui/DataFreshness';
import { RefreshFailedBanner } from '../../components/ui/RefreshFailedBanner';
import type { WeatherWarning } from '../../hooks/useWeatherPanel';
import { useLocale, useMessage } from '../../i18n';

const WeatherMap = lazy(() => import('../../components/weather/WeatherMap'));

const WIDE_QUERY = '(min-width: 1024px)';
const PANEL_OVERLAY = { right: 444, bottom: 300 };
const NO_OVERLAY = { right: 0, bottom: 0 };

const RISK_KINDS = [
  'tornado',
  'typhoon',
  'thunder-hail',
  'thunderstorm',
  'heavy-rain',
  'lightning',
  'freezing-rain',
  'snow',
  'wind',
  'rain',
  'fog',
  'dust',
  'haze',
  'heat',
  'cold',
] as const;

export default function WeatherAlertsPage() {
  const m = useMessage();
  const locale = useLocale();
  const narrow = useIsNarrow();
  const wide = useMatchMedia(WIDE_QUERY);
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === 'dark';
  const overview = useWeatherOverview();
  const history = useWeatherHistory();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hour, setHour] = useState(0);

  const freshness = {
    dataAt: overview.dataAt,
    fromSnapshot: overview.fromSnapshot,
    failed: overview.unreachable && overview.data !== null,
  };
  const groups = overview.data?.groups ?? [];
  const places = groups.flatMap((g) => g.places);
  const selected = places.find((p) => p.id === selectedId) ?? places[0];
  const group = groups.find((g) => g.places.some((p) => p.id === selected?.id));
  const placeIds = group ? group.places.map((p) => p.id) : [];
  const forecasts = useWeatherForecasts(placeIds);
  const outlooks = useWeatherOutlooks(placeIds);
  const generatedAt = overview.data?.generatedAt;
  const nowMs = generatedAt ? Date.parse(generatedAt) : Date.now();
  const timeZone = selected?.timeZone ?? 'UTC';
  const step = useMemo(() => stepAtHour(nowMs, timeZone, hour), [nowMs, timeZone, hour]);

  const copy = useMemo(() => {
    const table = (name: 'risks' | 'partialRisks') =>
      Object.fromEntries(RISK_KINDS.map((kind) => [kind, m(weatherKindMessage(name, kind))]));
    return { risks: table('risks'), partialRisks: table('partialRisks') };
  }, [m]);
  const markers = useMemo(
    () => (group ? groupMarkers(group.places, forecasts, step, copy, (w: WeatherWarning) => w.headline, dark) : []),
    [group, forecasts, step, copy, dark],
  );

  const token = overview.data?.mapboxToken ?? null;
  const select = (id: string) => {
    if (!group?.places.some((p) => p.id === id)) setHour(0);
    setSelectedId(id);
  };

  if (!overview.data || !group || !selected) {
    return (
      <PageScaffold data-view="weather-alerts" className="min-w-0">
        <PageHeader title={m(message('weatherPanel.title', {}))} freshness={freshness} />
        <PageBody className="flex flex-col gap-[16px]">
          {overview.data ? (
            <p className="text-meta text-text-muted">{m(message('weatherPanel.noPlaces', {}))}</p>
          ) : overview.failed ? (
            <InlineNotice tone="error">{m(message('weatherPanel.loadFailed', {}))}</InlineNotice>
          ) : (
            <p className="text-meta text-text-muted">{m(message('weatherPanel.loading', {}))}</p>
          )}
        </PageBody>
      </PageScaffold>
    );
  }

  const docked = wide && token !== null;
  const forecast = forecasts.get(selected.id);
  const outlook = outlooks.get(selected.id);
  const chart = forecast ? (
    <ForecastChart
      forecast={forecast}
      placeId={selected.id}
      placeName={docked ? selected.name : null}
      current={selected.current}
      timeZone={timeZone}
      air={outlook?.air ?? null}
      selectedHour={hour}
      onSelectHour={setHour}
      narrow={narrow}
      label={m(message('weatherPanel.chart', {}))}
    />
  ) : null;
  const panel = (
    <div
      data-weather-panel
      className={cn(
        'flex flex-col bg-surface',
        docked
          ? 'absolute right-[12px] top-[12px] z-10 max-h-[calc(100%-24px)] w-[432px] overflow-y-auto rounded-lg border border-border-strong shadow-[var(--shadow-e2)]'
          : !token && 'mx-auto w-full max-w-[720px]',
      )}
    >
      <header className="px-[16px] pb-[10px] pt-[14px]">
        <h1 className="text-h1 text-text">{m(message('weatherPanel.title', {}))}</h1>
        <div className="mt-[2px]">
          <DataFreshness {...freshness} />
        </div>
      </header>
      {overview.unreachable ? (
        <div className="px-[16px] pb-[10px]">
          <RefreshFailedBanner onRetry={retryWeatherReads} />
        </div>
      ) : null}
      <PlaceTabs places={places} selectedId={selected.id} darkGround={dark} onSelect={select} />
      <div key={selected.id} data-weather-detail={selected.id} className="weather-settle flex flex-col">
        <PlaceHeading place={selected} />
        <ConclusionBlock
          forecast={forecast}
          outlook={outlook}
          placeId={selected.id}
          timeZone={timeZone}
          nowMs={nowMs}
          digestLines={selected.digestLines ?? []}
        />
        {!docked && chart ? <div className="px-[16px] pb-[8px] pt-[6px]">{chart}</div> : null}
        {outlook?.air ? (
          <div className="px-[16px] pb-[12px] pt-[6px]">
            <AirPanel air={outlook.air} />
          </div>
        ) : null}
        <div className="mx-[16px] border-y border-border py-[10px]">
          <WarningsPanel
            warnings={selected.warnings}
            history={(history.data?.alerts ?? []).filter((row) => row.place === selected.id)}
            timeZone={timeZone}
            darkGround={dark}
          />
        </div>
        {outlook?.days ? (
          <div className="px-[16px] pt-[12px]">
            <WeekTable days={outlook.days} locale={locale} />
          </div>
        ) : null}
        <div className="px-[16px] pb-[12px] pt-[6px]">
          <SourcesDisclosure />
        </div>
      </div>
    </div>
  );

  return (
    <PageScaffold data-view="weather-alerts" className="h-full min-w-0">
      <div
        className={cn(
          'relative isolate flex min-h-0 flex-1 flex-col bg-surface',
          docked ? 'overflow-hidden' : 'overflow-y-auto',
        )}
      >
        {token ? (
          <div key={group.id} className={cn('weather-settle', docked ? 'absolute inset-0' : 'h-[276px] shrink-0')}>
            <Suspense fallback={<div className="h-full bg-inset" />}>
              <WeatherMap
                key={token}
                token={token}
                theme={dark ? 'dark' : 'light'}
                bounds={group.bounds}
                focusBounds={placeBounds(selected)}
                overlay={docked ? PANEL_OVERLAY : NO_OVERLAY}
                markers={markers}
                selectedId={selected.id}
                onSelect={select}
                narrow={narrow}
                zoomInLabel={m(message('weatherPanel.zoomIn', {}))}
                zoomOutLabel={m(message('weatherPanel.zoomOut', {}))}
              />
            </Suspense>
          </div>
        ) : null}
        {panel}
        {docked && chart ? (
          <div
            key={selected.id}
            data-weather-hours
            className="weather-settle absolute bottom-[12px] left-[12px] right-[456px] z-10 rounded-lg border border-border-strong bg-surface px-[16px] pb-[10px] pt-[12px] shadow-[var(--shadow-e2)]"
          >
            {chart}
          </div>
        ) : null}
      </div>
    </PageScaffold>
  );
}
