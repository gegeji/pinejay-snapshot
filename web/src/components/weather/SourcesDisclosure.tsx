import { message } from '../../../../src/shared/i18n/messages';
import { useMessage } from '../../i18n';
import { TextLink } from '../ui/TextLink';

export function SourcesDisclosure() {
  const m = useMessage();
  return (
    <details className="group border-t border-border pt-[6px]" data-weather-sources>
      <summary className="flex cursor-pointer list-none items-center justify-between text-meta text-text-muted [&::-webkit-details-marker]:hidden">
        <span>{m(message('weatherPanel.sources.title', {}))}</span>
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          aria-hidden="true"
          className="shrink-0 transition-transform group-open:rotate-180"
        >
          <path
            d="m6 9 6 6 6-6"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </summary>
      <ul className="flex flex-col gap-[2px] pt-[6px] text-meta text-text-muted">
        <li className="flex flex-wrap items-center gap-x-[6px]">
          <span>{m(message('weatherPanel.sources.map', {}))}</span>
          <TextLink intent="external" href="https://www.mapbox.com/about/maps/">
            {m(message('weatherPanel.sources.mapbox', {}))}
          </TextLink>
          <TextLink intent="external" href="https://www.openstreetmap.org/copyright">
            {m(message('weatherPanel.sources.openStreetMap', {}))}
          </TextLink>
        </li>
        <li className="flex flex-wrap items-center gap-x-[6px]">
          <span>{m(message('weatherPanel.sources.forecast', {}))}</span>
          <TextLink intent="external" href="https://open-meteo.com/">
            {m(message('weatherPanel.sources.openMeteo', {}))}
          </TextLink>
          <span>{m(message('weatherPanel.sources.license', {}))}</span>
        </li>
        <li>{m(message('weatherPanel.sources.qweather', {}))}</li>
        <li>{m(message('weatherPanel.sources.warnings', {}))}</li>
      </ul>
    </details>
  );
}
