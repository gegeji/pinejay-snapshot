import { Angry, Frown, Meh, Smile } from 'lucide-react';

import { airBadgeStyle } from '../../../../src/extensions/weather-alerts/assets/visuals.mjs';
import { airBand, type AirBand } from '../../../../src/shared/contracts/shared/weather-outlook';

const FACES = { good: Smile, moderate: Meh, sensitive: Frown, unhealthy: Angry } as const;

export function AirBadge({ aqi, size = 20 }: { aqi: number; size?: number }) {
  const band: AirBand = airBand(aqi);
  const Face = FACES[band];
  return (
    <span
      aria-hidden
      data-air-band={band}
      className="inline-flex shrink-0 items-center justify-center"
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.38), ...airBadgeStyle(band) }}
    >
      <Face size={Math.round(size * 0.72)} strokeWidth={2} />
    </span>
  );
}
