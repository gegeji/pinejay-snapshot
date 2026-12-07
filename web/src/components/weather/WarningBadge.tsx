import {
  warningBadgeStyle,
  warningKind,
  warningSeverity,
} from '../../../../src/extensions/weather-alerts/assets/visuals.mjs';
import type { WeatherWarning } from '../../../../src/shared/contracts/shared/weather-wire';
import { WeatherIcon } from './WeatherIcon';

export function WarningBadge({
  warning,
  size = 24,
  darkGround = false,
}: {
  warning: WeatherWarning;
  size?: number;
  darkGround?: boolean;
}) {
  const style = warningBadgeStyle(
    warningSeverity({ provider: warning.provider, level: warning.level, type: warning.type }),
    darkGround,
  );
  return (
    <span
      aria-hidden
      className="inline-flex shrink-0 items-center justify-center"
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.38), ...style }}
    >
      <WeatherIcon kind={warningKind(warning.type ?? '')} mono size={Math.round(size * 0.8)} />
    </span>
  );
}
