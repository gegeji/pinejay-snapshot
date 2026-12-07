import { expect, it } from 'vitest';
import { warningKind, weatherSvg } from './assets/visuals.mjs';
import { WARNING_NAMES } from './jma-source.js';
import official from './fixtures/official-warning-types.json' with { type: 'json' };

const officialNames = [
  ...official.qweather.events.map((event) => event.name),
  ...official.nws.events,
  ...official.kma.events,
  ...official.meteoalarm.events,
  ...official.msc.events,
  ...official.metMalaysia.events,
  ...Object.values(WARNING_NAMES).map((warning) => warning.name),
];

it('gives every official warning type a real icon instead of the unknown question mark', () => {
  const unmapped = officialNames.filter((name) => warningKind(name) === 'unknown');
  expect(unmapped).toEqual([]);
  const unknownSvg = weatherSvg('unknown');
  const kinds = new Set(officialNames.map((name) => warningKind(name)));
  for (const kind of kinds) expect(weatherSvg(kind), kind).not.toBe(unknownSvg);
});

it('resolves compound and non-Chinese names to the hazard they name', () => {
  const expected: Record<string, string> = {
    森林火险: 'fire',
    '森林（草原）火灾气象风险': 'fire',
    红旗警报: 'fire',
    'Red Flag Warning': 'fire',
    干旱: 'drought',
    干燥警报: 'drought',
    霾: 'haze',
    重污染天气: 'haze',
    沙尘暴: 'dust',
    扬尘风: 'dust',
    道路结冰: 'ice',
    电线积冰: 'ice',
    地质灾害: 'geohazard',
    山泥倾泻: 'geohazard',
    沿海洪水警报: 'flood',
    'Flash Flood Warning': 'flood',
    风暴潮: 'marine',
    海啸警报: 'marine',
    雪崩: 'avalanche',
    'Ashfall Warning': 'volcano',
    暴风雪: 'snow',
    风寒警报: 'cold',
    干热风: 'heat',
    飓风级大风: 'wind',
    'Hurricane Force Wind Warning': 'wind',
    'Hurricane Warning': 'typhoon',
    雷雨大风: 'thunderstorm',
    冻雾通知: 'fog',
    霜冻: 'cold',
    暴風警報: 'wind',
    濃霧注意報: 'fog',
    雷注意報: 'lightning',
    大雨警報: 'heavy-rain',
    土砂災害警報: 'geohazard',
    波浪警報: 'marine',
    着氷注意報: 'ice',
    폭풍해일: 'marine',
    황사: 'dust',
    医疗气象: 'health',
    脑卒中气象风险: 'health',
    累计降水风险: 'rain',
    农业气象风险: 'general',
    灾害风险预警: 'general',
    其他预警: 'general',
    空间天气: 'general',
  };
  for (const [name, kind] of Object.entries(expected)) expect(warningKind(name), name).toBe(kind);
});

it('keeps the question mark for a type name that no rule recognizes', () => {
  expect(warningKind('')).toBe('unknown');
  expect(warningKind('完全未知的类型')).toBe('unknown');
});
