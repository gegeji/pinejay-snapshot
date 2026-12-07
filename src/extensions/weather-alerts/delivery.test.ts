import { describe, expect, it } from 'vitest';
import { parseMarkdown } from 'chat';
import { compileTelegramRichMarkdown } from '../../shared/channels/telegram-rich-message.js';
import { sanitizeTelegramLegacyMarkdownWithSafety } from '../../shared/channels/telegram-markdown-sanitize.js';
import { renderWeatherChanges } from './delivery.js';
import type { NormalizedWeatherAlert, WeatherAlertTransition } from './types.js';
import shenzhen from './__fixtures__/shenzhen-20261002.json' with { type: 'json' };
const warning: NormalizedWeatherAlert = {
  areaName: '广东省佛山市高明区',
  file: 'a',
  identifier: 'a',
  reference: 'a',
  headline: '高明区发布暴雨橙色预警',
  type: '暴雨',
  level: '橙色',
  issuedAt: '2026-09-13 18:00:00',
  expiresAt: null,
  content: '',
  detailAvailable: true,
  sourceUrl: 'https://www.weather.com.cn/alarm/a',
};
describe('weather channel copy', () => {
  it('names the affected subscription and its partial coverage instead of only the issuing city', () => {
    const current = { ...shenzhen['111'], coverage: 'local' as const };
    const text = renderWeatherChanges([
      { areaName: '广东省深圳市坪山区', kind: 'issued', previous: null, current, detectedAt: '2026-10-02T11:40:00Z' },
    ]);
    expect(text).toContain('**坪山区（部分地区）**：新增[暴雨橙色预警]');
    expect(text).not.toContain('周边');
    const nearby = renderWeatherChanges([
      {
        areaName: '广东省深圳市坪山区',
        kind: 'issued',
        previous: null,
        current: { ...shenzhen['98'], coverage: 'nearby' },
        detectedAt: '2026-10-02T08:40:00Z',
      },
    ]);
    expect(nearby).toContain('**坪山区周边，深圳市**：');
  });
  it.each([
    {
      name: 'two different nearby warnings from Shenzhen and Huizhou',
      focus: '广东省深圳市坪山区',
      coverage: 'nearby' as const,
      warnings: [
        { areaName: '广东省深圳市', type: '暴雨', level: '橙色' },
        { areaName: '广东省惠州市', type: '暴雨', level: '红色' },
      ],
      labels: ['坪山区周边，深圳市：新增暴雨橙色预警', '坪山区周边，惠州市：新增暴雨红色预警'],
    },
    {
      name: 'three local warnings in Gaoming',
      focus: '广东省佛山市高明区',
      coverage: 'local' as const,
      warnings: [
        { areaName: '广东省佛山市高明区', type: '暴雨', level: '橙色' },
        { areaName: '广东省佛山市高明区', type: '雷电', level: '黄色' },
        { areaName: '广东省佛山市高明区', type: '雷雨大风', level: '黄色' },
      ],
      labels: ['高明区：新增暴雨橙色预警', '高明区：新增雷电黄色预警', '高明区：新增雷雨大风黄色预警'],
    },
  ])('keeps one visible line per change in rich text and captions: $name', ({ focus, coverage, warnings, labels }) => {
    const transitions: WeatherAlertTransition[] = warnings.map((item, index) => ({
      areaName: focus,
      kind: 'issued',
      previous: null,
      current: {
        ...warning,
        ...item,
        identifier: `warning-${index}`,
        file: `warning-${index}`,
        coverage,
        sourceUrl: `https://www.weather.com.cn/alarm/warning-${index}.html`,
      },
      detectedAt: '2026-10-02T11:40:00Z',
    }));
    const text = renderWeatherChanges(transitions);
    const tree = parseMarkdown(compileTelegramRichMarkdown(text).markdown);
    expect(tree.children).toHaveLength(1);
    const paragraph = tree.children[0];
    expect(paragraph.type).toBe('paragraph');
    if (paragraph.type !== 'paragraph') throw new Error('Expected warning paragraph');
    expect(paragraph.children.filter((node) => node.type === 'break')).toHaveLength(labels.length - 1);
    expect(paragraph.children.filter((node) => node.type === 'link')).toHaveLength(labels.length);
    const caption = sanitizeTelegramLegacyMarkdownWithSafety(text);
    expect(caption.markdownSafe).toBe(true);
    expect(
      caption.text.split('\n').map((line) =>
        line
          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
          .replace(/\*/g, '')
          .trimEnd(),
      ),
    ).toEqual(labels);
  });

  it('explicitly links the cleared warning without source-process explanations', () => {
    const text = renderWeatherChanges([
      {
        areaName: warning.areaName,
        kind: 'cleared',
        current: null,
        previous: warning,
        detectedAt: '2026-09-13T14:13:01Z',
      },
    ]);
    expect(text).toBe('**高明区**：[暴雨橙色预警](https://www.weather.com.cn/alarm/a)已解除');
    expect(text).not.toMatch(/单独|通告|清单|建议|巡检|解除时间/);
  });
  it('retains official warning facts and source in the image-failure fallback', () => {
    const text = renderWeatherChanges([
      {
        areaName: warning.areaName,
        kind: 'issued',
        current: warning,
        previous: null,
        detectedAt: '2026-09-13T14:13:01Z',
      },
    ]);
    expect(text).toContain('暴雨橙色预警');
    expect(text).toContain(warning.sourceUrl);
    expect(text).not.toMatch(/公里|建议|巡检/);
  });
});
