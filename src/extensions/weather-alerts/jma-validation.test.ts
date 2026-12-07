import { expect, it } from 'vitest';
import { parseJmaWarnings } from './jma-source.js';
import type { WeatherAlertAreaRow } from './types.js';

const area = {
  area_name: '東京地方',
  source_location_id: '130000',
  provider_config_json: '{"matchTerms":["東京地方"]}',
} as WeatherAlertAreaRow;
const definition = { class10s: { '130010': { name: '東京地方' }, '130020': { name: '伊豆諸島北部' } } };

it('accepts a code-less official none marker and clears only its report family', () => {
  const report = (dataTypeCode: string, time: string, kinds: unknown[]) => ({
    dataTypeCode,
    reportDatetime: time,
    warning: { class10Items: [{ areaCode: '130010', kinds }] },
  });
  const raw = [
    report('VPWW55', '2026-09-19T09:00:00+09:00', [{ code: '10', status: '発表' }]),
    report('VPWW61', '2026-09-19T09:30:00+09:00', [{ code: '14', status: '発表' }]),
    report('VPWW55', '2026-09-19T10:00:00+09:00', [{ status: '発表警報・注意報はなし' }]),
  ];
  expect(parseJmaWarnings(raw, definition, area).map((a) => a.type)).toEqual(['雷注意報']);
});
it('rejects malformed warning groups rather than turning them into an all-clear', () => {
  for (const raw of [
    [null],
    [{}],
    [{ reportDatetime: '2026-09-19T10:00:00+09:00', warning: { class10Items: [null] } }],
    [
      {
        reportDatetime: '2026-09-19T10:00:00+09:00',
        warning: { class10Items: [{ areaCode: '130010', kinds: [null] }] },
      },
    ],
    [
      {
        reportDatetime: '2026-09-19T10:00:00+09:00',
        warning: { class10Items: [{ areaCode: '130010', kinds: 'bad' }] },
      },
    ],
  ])
    expect(() => parseJmaWarnings(raw, definition, area)).toThrow();
});
it('separates Tokyo mainland from the islands and respects later explicit releases', () => {
  const active = {
    reportDatetime: '2026-09-19T10:00:00+09:00',
    warning: {
      class10Items: [
        { areaCode: '130010', kinds: [{ code: '14', status: '発表' }] },
        { areaCode: '130020', kinds: [{ code: '15', status: '発表' }] },
      ],
    },
  };
  expect(parseJmaWarnings([active], definition, area).map((a) => a.type)).toEqual(['雷注意報']);
  const release = {
    reportDatetime: '2026-09-19T11:00:00+09:00',
    warning: { class10Items: [{ areaCode: '130010', kinds: [{ code: '14', status: '解除' }] }] },
  };
  expect(parseJmaWarnings([release, active], definition, area)).toEqual([]);
});
