import { isParameterlessMessageKey, message, type MessageRef } from '../../../../src/shared/i18n/messages';
import { weatherSvg } from '../../../../src/extensions/weather-alerts/assets/visuals.mjs';

export function WeatherIcon({
  kind,
  mono = false,
  size = 28,
  className,
}: {
  kind: string;
  mono?: boolean;
  size?: number;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={className}
      style={{ display: 'inline-block', width: size, height: (size * 44) / 48, flexShrink: 0, lineHeight: 0 }}
      dangerouslySetInnerHTML={{ __html: weatherSvg(kind, mono) }}
    />
  );
}

export function weatherKindMessage(group: 'conditions' | 'risks' | 'partialRisks', kind: string): MessageRef {
  const key = `weatherMap.${group}.${kind}`;
  return message(isParameterlessMessageKey(key) ? key : 'weatherMap.unknown', {} as never);
}
