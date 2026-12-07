import { message } from '../../../../src/shared/i18n/messages';
import type { WeatherNowcast } from '../../../../src/shared/contracts/shared/weather-wire';
import { useMessage } from '../../i18n';
import { mmText } from './weatherCopy';

const HEIGHT = 56;
const AXIS = 14;
const CELL = 60;

export function NowcastBars({ nowcast }: { nowcast: WeatherNowcast }) {
  const m = useMessage();
  const cells = nowcast.cells;
  const top = Math.max(1, ...cells.map((c) => c.precipitationMm ?? 0));
  const caption = m(message('weatherPanel.nowcast.caption', {}));
  const labels = [
    [0, m(message('weatherPanel.now', {})), 'start'],
    [2, m(message('weatherPanel.nowcast.after30m', {})), 'middle'],
    [4, m(message('weatherPanel.nowcast.after1h', {})), 'middle'],
    [8, m(message('weatherPanel.nowcast.after2h', {})), 'end'],
  ] as const;
  return (
    <figure className="m-0 flex max-w-[480px] flex-col gap-[4px]" data-nowcast>
      <figcaption className="text-meta text-text-secondary">{caption}</figcaption>
      <svg
        viewBox={`0 0 ${cells.length * CELL} ${HEIGHT + AXIS + 4}`}
        className="block h-auto w-full"
        role="img"
        aria-label={caption}
      >
        <line x1={0} x2={cells.length * CELL} y1={HEIGHT} y2={HEIGHT} stroke="var(--color-border-strong)" />
        {cells.map((cell, index) => {
          const mm = cell.precipitationMm ?? 0;
          if (mm <= 0) return null;
          const h = Math.max(2, (mm / top) * HEIGHT);
          return (
            <rect
              key={cell.endAt}
              data-nowcast-cell={mmText(mm)}
              x={index * CELL + 3}
              y={HEIGHT - h}
              width={CELL - 6}
              height={h}
              rx={2}
              fill="var(--color-chart-1)"
            />
          );
        })}
        {labels.map(([index, text, anchor]) => (
          <text
            key={index}
            x={index * CELL}
            y={HEIGHT + AXIS}
            textAnchor={anchor}
            className="fill-text-muted text-[11px]"
          >
            {text}
          </text>
        ))}
      </svg>
    </figure>
  );
}
