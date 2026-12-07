import { weatherKindFromWmo } from '../../../../src/extensions/weather-alerts/assets/visuals.mjs';
import { message } from '../../../../src/shared/i18n/messages';
import type { WeatherFocusPlace } from '../../../../src/shared/contracts/shared/weather-wire';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { WarningBadge } from './WarningBadge';
import { WeatherIcon } from './WeatherIcon';
import { conditionWord, temp } from './weatherCopy';

export function PlaceTabs({
  places,
  selectedId,
  darkGround,
  onSelect,
}: {
  places: readonly WeatherFocusPlace[];
  selectedId: string;
  darkGround: boolean;
  onSelect: (id: string) => void;
}) {
  const m = useMessage();
  return (
    <div
      role="group"
      aria-label={m(message('weatherPanel.places', {}))}
      className="flex shrink-0 gap-[20px] overflow-x-auto px-[16px]"
    >
      {places.map((place) => {
        const selected = place.id === selectedId;
        return (
          <button
            key={place.id}
            type="button"
            aria-pressed={selected}
            data-place-tab={place.id}
            onClick={() => onSelect(place.id)}
            className={cn(
              'focus-ring flex shrink-0 items-center gap-[5px] border-b-2 pb-[8px] pt-[6px] text-[14px] leading-[20px] outline-none transition-colors duration-150 motion-reduce:transition-none',
              selected
                ? 'border-accent font-semibold text-text'
                : 'border-transparent text-text-secondary hover:text-text',
            )}
          >
            {place.name}
            {place.warnings[0] ? <WarningBadge warning={place.warnings[0]} size={18} darkGround={darkGround} /> : null}
          </button>
        );
      })}
    </div>
  );
}

export function PlaceHeading({ place }: { place: WeatherFocusPlace }) {
  const m = useMessage();
  const current = place.current;
  const kind = weatherKindFromWmo(current?.code, current?.isDay ?? true);
  return (
    <div className="flex items-center gap-[8px] px-[16px] pb-[6px] pt-[14px]">
      <h2 className="min-w-0 grow truncate text-[28px] font-semibold leading-[36px] text-text">{place.name}</h2>
      {current ? (
        <>
          <WeatherIcon kind={kind} size={26} />
          <span className="flex shrink-0 gap-[4px] text-[13px] leading-[18px] text-text-secondary">
            <span>{m(message('weatherPanel.now', {}))}</span>
            <span>{conditionWord(m, kind)}</span>
          </span>
          <span className="shrink-0 text-[28px] font-semibold leading-[36px] tabular-nums text-text">
            {temp(current.temperatureC)}
          </span>
        </>
      ) : null}
    </div>
  );
}
