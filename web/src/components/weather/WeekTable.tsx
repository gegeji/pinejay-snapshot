import { weatherKindFromWmo } from '../../../../src/extensions/weather-alerts/assets/visuals.mjs';
import { message } from '../../../../src/shared/i18n/messages';
import type { WeatherOutlookDay } from '../../../../src/shared/contracts/shared/weather-wire';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { WeatherIcon } from './WeatherIcon';
import { conditionWord, mmText, percentText } from './weatherCopy';

const range = (low: number | null, high: number | null) =>
  low === null || high === null ? '–' : `${Math.round(low)}~${Math.round(high)}°`;

const ROW = 'col-span-5 grid grid-cols-subgrid items-center whitespace-nowrap';

export function WeekTable({ days, locale }: { days: readonly WeatherOutlookDay[]; locale: string }) {
  const m = useMessage();
  const weekday = (date: string) =>
    new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));
  const heading = (index: number, date: string) =>
    index === 0
      ? m(message('weatherPanel.week.today', {}))
      : index === 1
        ? m(message('weatherPanel.week.tomorrow', {}))
        : index === 2
          ? m(message('weatherPanel.week.dayAfter', {}))
          : weekday(date);
  return (
    <section className="flex min-w-0 flex-col" data-week>
      <div className="grid grid-cols-[minmax(64px,auto)_minmax(0,1fr)_repeat(3,minmax(52px,auto))] gap-x-[8px]">
        <div className={cn(ROW, 'h-[24px] text-meta text-text-muted')}>
          <h3 className="col-span-2 text-[15px] font-semibold leading-[20px] text-text">
            {m(message('weatherPanel.week.title', {}))}
          </h3>
          <span className="text-right">{m(message('weatherPanel.week.chance', {}))}</span>
          <span className="text-right">{m(message('weatherPanel.week.rain', {}))}</span>
          <span className="text-right">{m(message('weatherPanel.week.range', {}))}</span>
        </div>
        {days.map((day, index) => {
          const kind = weatherKindFromWmo(day.code, true);
          return (
            <div key={day.date} className={cn(ROW, 'h-[30px] text-row tabular-nums text-text')}>
              <span className="font-semibold">{heading(index, day.date)}</span>
              <span className="flex min-w-0 items-center gap-[5px]">
                {day.code === null ? null : (
                  <>
                    <WeatherIcon kind={kind} size={22} />
                    <span data-week-condition className="truncate text-meta text-text-secondary">
                      {conditionWord(m, kind)}
                    </span>
                  </>
                )}
              </span>
              <span className={cn('text-right', (day.precipitationMm ?? 0) > 0 && 'font-semibold')}>
                {day.precipitationProbability === null ? '–' : `${percentText(day.precipitationProbability)}%`}
              </span>
              <span className="text-right">
                {day.precipitationMm === null ? '–' : `${mmText(day.precipitationMm)} mm`}
              </span>
              <span className="text-right">{range(day.lowC, day.highC)}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}
