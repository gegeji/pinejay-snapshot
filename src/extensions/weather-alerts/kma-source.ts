import { createHash } from 'node:crypto';

import { parse, type DefaultTreeAdapterMap } from 'parse5';

import { matchesConfiguredTerms, parseWeatherProviderConfig } from './provider-config.js';
import type { NormalizedWeatherAlert, WeatherAlertAreaRow } from './types.js';
import type { WeatherSourceDeps } from './sources.js';

type Element = DefaultTreeAdapterMap['element'];
type Node = DefaultTreeAdapterMap['node'];

const SOURCE_URL = 'https://www.weather.go.kr/w/wnuri-fct2021/weather/warning.do';
const HTTP_TIMEOUT_MS = 5_000;

function isElement(node: Node): node is Element {
  return typeof node === 'object' && node !== null && 'tagName' in node;
}

function attr(element: Element, name: string): string | null {
  return element.attrs.find((item) => item.name === name)?.value ?? null;
}

function children(node: Node): Node[] {
  return 'childNodes' in node && Array.isArray(node.childNodes) ? (node.childNodes as Node[]) : [];
}

function descendants(node: Node): Node[] {
  const out: Node[] = [];
  for (const child of children(node)) out.push(child, ...descendants(child));
  return out;
}

function nodeText(node: Node): string {
  if ('value' in node && typeof node.value === 'string') return node.value;
  return children(node).map(nodeText).join(' ').replace(/\s+/g, ' ').trim();
}

export function parseKmaWarnings(raw: string, area: WeatherAlertAreaRow): NormalizedWeatherAlert[] {
  const document = parse(raw) as unknown as Node;
  const table = [document, ...descendants(document)].find(
    (node): node is Element => isElement(node) && node.tagName === 'table' && attr(node, 'id') === 'current-warnings',
  );
  if (!table) throw new Error('KMA current-warning response has no authoritative warning table');
  const terms = parseWeatherProviderConfig(area).matchTerms ?? [area.source_location_id];
  return descendants(table)
    .filter((node): node is Element => isElement(node) && node.tagName === 'tr')
    .flatMap((row) => {
      const cells = descendants(row).filter((node): node is Element => isElement(node) && node.tagName === 'td');
      if (cells.length < 5) return [];
      const [typeCell, levelCell, locationCell, issuedCell, effectiveCell, releaseCell] = cells;
      if (!typeCell || !levelCell || !locationCell || !issuedCell || !effectiveCell) return [];
      const warningType = nodeText(typeCell);
      const level = nodeText(levelCell);
      const officialAreas = nodeText(locationCell);
      const issuedAt = nodeText(issuedCell);
      const effectiveAt = nodeText(effectiveCell);
      const release = releaseCell ? nodeText(releaseCell) : '';
      if (!warningType || !level || !officialAreas || !issuedAt || !matchesConfiguredTerms(officialAreas, terms)) {
        return [];
      }
      const identifier = `kma-${createHash('sha256')
        .update(JSON.stringify({ warningType, level, officialAreas, issuedAt, effectiveAt }))
        .digest('hex')
        .slice(0, 24)}`;
      return [
        {
          areaName: area.area_name,
          file: identifier,
          identifier,
          reference: effectiveAt || issuedAt,
          headline: `${area.area_name}：${warningType}${level}`,
          type: warningType,
          level,
          issuedAt,
          expiresAt: null,
          content: [
            `官方适用地区：${officialAreas}`,
            effectiveAt ? `生效：${effectiveAt}` : '',
            release ? `预计解除：${release}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
          detailAvailable: true,
          sourceUrl: 'https://www.weather.go.kr/w/weather/warning/status.do',
        },
      ];
    });
}

export async function fetchKmaWarnings(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<NormalizedWeatherAlert[]> {
  const response = await (deps.fetchHttp ?? fetch)(SOURCE_URL, {
    headers: { 'user-agent': 'NanoClawWeather/1.0 (personal Host weather monitor)' },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`KMA warning page returned HTTP ${response.status}`);
  return parseKmaWarnings(await response.text(), area);
}
