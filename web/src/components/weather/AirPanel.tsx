import { useState } from 'react';

import { message } from '../../../../src/shared/i18n/messages';
import type { WeatherAir } from '../../../../src/shared/contracts/shared/weather-wire';
import { useMessage } from '../../i18n';
import { DisclosureToggle } from '../ui/DisclosureToggle';
import { AirBadge } from './AirBadge';
import { airLevelWord } from './weatherCopy';

const round = (value: number | null) => (value === null ? '–' : String(Math.round(value)));

export function AirPanel({ air }: { air: WeatherAir }) {
  const m = useMessage();
  const [open, setOpen] = useState(false);
  const current = air.current.usAqi;
  const periods = [
    ['today', 'weatherPanel.air.today'],
    ['tomorrow', 'weatherPanel.air.tomorrow'],
    ['dayAfter', 'weatherPanel.air.dayAfter'],
  ] as const;
  const pollutants = [
    ['weatherPanel.air.pm25', air.current.pm2_5],
    ['weatherPanel.air.pm10', air.current.pm10],
    ['weatherPanel.air.ozone', air.current.ozone],
    ['weatherPanel.air.no2', air.current.nitrogenDioxide],
  ] as const;
  return (
    <section className="flex flex-col gap-[10px]" data-air-panel>
      <div className="flex items-center justify-between gap-[8px]">
        <div className="flex items-baseline gap-[8px]">
          <h3 className="text-[15px] font-semibold leading-[20px] text-text">
            {m(message('weatherPanel.air.title', {}))}
          </h3>
          <span className="text-meta text-text-muted">{m(message('weatherPanel.air.standard', {}))}</span>
        </div>
        <DisclosureToggle expanded={open} onToggle={() => setOpen((v) => !v)}>
          {m(message('weatherPanel.air.details', {}))}
        </DisclosureToggle>
      </div>
      <div className="flex flex-wrap items-center gap-x-[12px] gap-y-[10px]">
        {current !== null ? (
          <div className="flex shrink-0 items-center gap-[8px]">
            <span className="text-[30px] font-semibold leading-[36px] tabular-nums text-text">{round(current)}</span>
            <AirBadge aqi={current} size={28} />
            <span className="flex flex-col whitespace-nowrap">
              <span className="text-meta text-text-muted">{m(message('weatherPanel.now', {}))}</span>
              <span className="text-row text-text">{airLevelWord(m, current)}</span>
            </span>
          </div>
        ) : null}
        <div className="flex min-w-[240px] grow basis-0 gap-[8px]">
          {periods.map(([key, label]) => {
            const value = air.periods[key];
            return (
              <div key={key} className="flex min-w-0 grow basis-0 flex-col gap-[2px]">
                <span className="text-meta text-text-muted">{m(message(label, {}))}</span>
                {value === null ? (
                  <span className="text-[14px] leading-[20px] text-text-muted">{round(null)}</span>
                ) : (
                  <span className="flex items-center gap-[4px]">
                    <AirBadge aqi={value} size={18} />
                    <span className="text-[14px] font-semibold leading-[20px] tabular-nums text-text">
                      {round(value)}
                    </span>
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {open ? (
        <dl className="m-0 flex gap-[8px] border-t border-border pt-[10px]" data-air-details>
          {pollutants.map(([label, value]) => (
            <div key={label} className="flex min-w-0 grow basis-0 flex-col gap-[2px]">
              <dt className="text-meta text-text-muted">{m(message(label, {}))}</dt>
              <dd className="m-0 flex items-baseline gap-[3px] text-[14px] font-semibold leading-[20px] tabular-nums text-text">
                {value === null ? (
                  '–'
                ) : (
                  <>
                    {Math.round(value * 10) / 10}
                    <span className="text-[11px] font-normal text-text-muted">
                      {m(message('weatherPanel.air.unit', {}))}
                    </span>
                  </>
                )}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </section>
  );
}
