import type {
  HostMessageCapabilities,
  HostModelCapabilities,
  HostRenderCapabilities,
  HostSessionCapabilities,
} from '../../shared/contracts/host-capabilities.js';
import type { HostExtensionEvent } from '../../shared/contracts/host-extension.js';

export interface WeatherHost {
  readonly messages: HostMessageCapabilities;
  readonly sessions: HostSessionCapabilities;
  readonly render: HostRenderCapabilities;
  readonly models: HostModelCapabilities;
  recordEvent(event: Omit<HostExtensionEvent, 'causationId' | 'taskId'>): void;
}

let bound: WeatherHost | null = null;

export function bindWeatherHost(host: WeatherHost | null): void {
  bound = host;
}

export function weatherHost(): WeatherHost {
  if (!bound) throw new Error('Weather extension is not set up');
  return bound;
}
