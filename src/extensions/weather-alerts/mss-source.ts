import { parseFragment } from 'parse5';
import type { NormalizedWeatherAlert, WeatherAlertAreaRow } from './types.js';
import type { WeatherSourceDeps } from './sources.js';

const SOURCE = 'https://www.weather.gov.sg/wp-content/themes/wiptheme/page-functions/functions-ajax-warningbar.php';
function plainText(html: string): string {
  const walk = (node: { nodeName?: string; value?: string; childNodes?: unknown[] }): string =>
    ['script', 'style'].includes(node.nodeName ?? '')
      ? ''
      : (node.value ?? (node.childNodes ?? []).map((child) => walk(child as typeof node)).join(' '));
  return walk(parseFragment(html)).replace(/\s+/g, ' ').trim();
}

export function parseMssWarnings(raw: unknown, area: WeatherAlertAreaRow): NormalizedWeatherAlert[] {
  if (!Array.isArray(raw)) throw new Error('MSS warning response is not an array');
  const alerts: NormalizedWeatherAlert[] = [];
  for (const group of raw) {
    if (!group || !Array.isArray(group.warnings)) throw new Error('MSS warning group is malformed');
    for (const warning of group.warnings) {
      if (warning.module !== 'H' || ![true, 1, '1'].includes(warning.show)) continue;
      if (!['string', 'number'].includes(typeof warning.id) || typeof warning.content !== 'string')
        throw new Error('MSS heavy-rain warning identity missing');
      const content = plainText(warning.content);
      if (!content) throw new Error('MSS heavy-rain warning content missing');
      const id = `mss:H:${warning.id}`;
      alerts.push({
        areaName: area.area_name,
        file: id,
        identifier: id,
        reference: String(warning.id),
        headline: content,
        type: /thunder/i.test(content) ? 'Thunderstorm' : 'Heavy rain',
        level: null,
        issuedAt: null,
        expiresAt: null,
        content,
        detailAvailable: true,
        sourceUrl: 'https://www.weather.gov.sg/warning-heavy-rain/',
      });
    }
  }
  return alerts;
}

export async function fetchMssWarnings(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<NormalizedWeatherAlert[]> {
  const response = await (deps.fetchHttp ?? fetch)(SOURCE, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`MSS warnings HTTP ${response.status}`);
  return parseMssWarnings(await response.json(), area);
}
