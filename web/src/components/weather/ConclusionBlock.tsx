import { nowcastSummary, rainConclusion, rainPeriods } from '../../../../src/shared/contracts/shared/weather-outlook';
import type { WeatherForecast, WeatherOutlook } from '../../../../src/shared/contracts/shared/weather-wire';
import { useMessage } from '../../i18n';
import { NowcastBars } from './NowcastBars';
import { conclusionText, nowcastSentence } from './weatherCopy';

export function ConclusionBlock({
  forecast,
  outlook,
  placeId,
  timeZone,
  nowMs,
  digestLines,
}: {
  forecast: WeatherForecast | undefined;
  outlook: WeatherOutlook | undefined;
  placeId: string;
  timeZone: string;
  nowMs: number;
  digestLines: readonly string[];
}) {
  const m = useMessage();
  const series = forecast?.places[placeId];
  const conclusion =
    digestLines.length === 0 && forecast && series?.precipitationMm && series.precipitationProbability
      ? conclusionText(
          m,
          rainConclusion(
            rainPeriods(forecast.hours, series.precipitationMm, series.precipitationProbability, nowMs, timeZone),
            timeZone,
          ),
        )
      : null;
  const summary = outlook?.nowcast ? nowcastSummary(outlook.nowcast.cells, nowMs) : null;
  const sentence = summary ? nowcastSentence(m, summary, timeZone) : null;
  if (!conclusion && !sentence && digestLines.length === 0) return null;
  return (
    <div className="flex flex-col gap-[4px] px-[16px] pb-[12px]" data-conclusion>
      {digestLines.map((line) => (
        <h3 key={line} className="text-[15px] font-semibold leading-[22px] text-text" data-conclusion-title>
          {line}
        </h3>
      ))}
      {conclusion ? (
        <h3 className="text-[15px] font-semibold leading-[22px] text-text" data-conclusion-title>
          {conclusion.title}
        </h3>
      ) : null}
      <div className="flex flex-wrap gap-x-[8px] text-[13px] leading-[18px] text-text-secondary">
        {conclusion?.chance ? <span>{conclusion.chance}</span> : null}
        {sentence ? <span data-nowcast-sentence>{sentence}</span> : null}
      </div>
      {summary?.kind === 'rain' && outlook?.nowcast ? <NowcastBars nowcast={outlook.nowcast} /> : null}
    </div>
  );
}
