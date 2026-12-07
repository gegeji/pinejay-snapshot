import { describe, expect, it } from 'vitest';
import { groupDigestPlaces, weatherDigestHtml, type DigestPlace } from './digest-card.js';

const periods = [
  {
    key: 'day',
    label: '白天',
    startAt: '2026-09-14T00:00:00Z',
    endAt: '2026-09-14T10:00:00Z',
    lowC: 26,
    highC: 31,
    conditionCode: '305',
    conditionText: '小雨',
    hours: 10,
  },
  {
    key: 'night',
    label: '夜间',
    startAt: '2026-09-14T10:00:00Z',
    endAt: '2026-09-15T00:00:00Z',
    lowC: 22,
    highC: 25,
    conditionCode: '151',
    conditionText: '多云',
    hours: 14,
  },
] as DigestPlace['periods'];

const place = (over: Partial<DigestPlace> = {}): DigestPlace => ({
  name: '高明区',
  timeZone: 'Asia/Shanghai',
  date: '2026-09-14',
  warnings: [],
  warningsUnknown: false,
  rain: { startAt: 0, endAt: 0, from: 14, to: 20, totalMm: 12.4, maxProbability: 80, peakMm: 4 },
  lines: [
    {
      kind: 'rain',
      day: 'today',
      sentence: '14 时至 20 时可能下雨，记得带伞',
      detail: '今天还有约 12 mm，概率最高 80%',
    },
  ],
  aqi: 68,
  periods,
  ...over,
});

describe('weatherDigestHtml', () => {
  it('writes each line with its numbers under it, and no source line', () => {
    const html = weatherDigestHtml([place()]);
    expect(html).toContain('data-widget-ready="true"');
    expect(html).toContain('09/14');
    expect(html).toContain('日间 08 至 18 时');
    expect(html).toContain('夜间 18 至次日 08 时');
    expect(html).toContain('14 时至 20 时可能下雨，记得带伞');
    expect(html).toContain('今天还有约 12 mm，概率最高 80%');
    expect(html).toContain('中等，今天最高 AQI 68');
    expect(html).toContain('26~31°');
    expect(html).toContain('22~25°');
    expect(html).not.toContain('Open-Meteo');
    expect(html).not.toContain('<footer');
  });
  it('does not repeat the night in the condition word', () => {
    const html = weatherDigestHtml([place()]);
    expect(html).toContain('夜间 多云');
    expect(html).not.toContain('夜间 夜间');
  });
  it('leaves a quiet place with only its icons, temperatures and air', () => {
    const quiet = weatherDigestHtml([place({ rain: { kind: 'dry' }, lines: [] })]);
    expect(quiet).not.toContain('class="strong"');
    expect(quiet).not.toContain('没有雨');
    expect(quiet).toContain('AQI 68');
    expect(weatherDigestHtml([place({ aqi: null })])).not.toContain('AQI');
  });
  it('shows a line without numbers on its own and escapes the sentence', () => {
    const html = weatherDigestHtml([
      place({ lines: [{ kind: 'uv', day: 'today', sentence: '<i>防晒</i>', detail: null }] }),
    ]);
    expect(html).toContain('&lt;i&gt;防晒&lt;/i&gt;');
    expect(html).not.toContain('<div class="detail">');
  });
  it('names the air level by its category from 101 up', () => {
    expect(weatherDigestHtml([place({ aqi: 128 })])).toContain('对敏感人群不健康，最高 AQI 128');
    expect(weatherDigestHtml([place({ aqi: 168 })])).toContain('不健康，今天最高 AQI 168');
    expect(weatherDigestHtml([place({ aqi: 250 })])).toContain('非常不健康，今天最高 AQI 250');
    expect(weatherDigestHtml([place({ aqi: 320 })])).toContain('危险，今天最高 AQI 320');
  });
  it('shows warnings, escapes source text, and leaves an unconfirmed state to the caption', () => {
    const html = weatherDigestHtml([
      place({
        warnings: [{ label: '<b>暴雨</b>黄色预警', provider: 'china-weather', type: '暴雨', level: '黄色' }],
        warningsUnknown: true,
      }),
    ]);
    expect(html).toContain('&lt;b&gt;暴雨&lt;/b&gt;黄色预警');
    expect(html).not.toContain('预警信息未知');
  });
  it('shows tomorrow lines in the same style as today', () => {
    const html = weatherDigestHtml([
      place({
        lines: [
          { kind: 'rain', day: 'today', sentence: '14 时至 20 时可能下雨，记得带伞', detail: null },
          { kind: 'rain', day: 'tomorrow', sentence: '明天 8 时至 20 时可能有雷雨', detail: '明天约 44 mm' },
        ],
      }),
    ]);
    expect(html.match(/class="strong"/g)).toHaveLength(2);
    expect(html).toContain('明天约 44 mm');
  });
  it('has no separator dots', () => {
    expect(weatherDigestHtml([place()])).not.toContain('·');
  });
  it('renders every supported locale', () => {
    for (const locale of ['en', 'zh-HK', 'ja'] as const)
      expect(weatherDigestHtml([place()], locale)).toContain('AQI 68');
  });
});

describe('groupDigestPlaces', () => {
  it('puts at most three places in an image', () => {
    const groups = groupDigestPlaces(
      ['a', 'b', 'c', 'd'].map((name) => place({ name })),
      'zh-CN',
    );
    expect(groups.map((g) => g.map((p) => p.name))).toEqual([['a', 'b', 'c'], ['d']]);
  });
  it('keeps places of another date in their own image', () => {
    const groups = groupDigestPlaces([place(), place({ name: 'b', date: '2026-09-15' })], 'zh-CN');
    expect(groups).toHaveLength(2);
  });
});
