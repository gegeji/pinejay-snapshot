import { describe, expect, it } from 'vitest';

import { diffWeatherAlerts, transitionTaskId } from './transitions.js';
import type { NormalizedWeatherAlert } from './types.js';

function alert(overrides: Partial<NormalizedWeatherAlert> = {}): NormalizedWeatherAlert {
  return {
    areaName: '广东省广州市南沙区',
    file: 'warning.html',
    identifier: 'warning-1',
    reference: 'warning-1',
    headline: '雷雨大风黄色预警',
    type: '雷雨大风',
    level: '黄色',
    issuedAt: '2026-08-26 05:52:00',
    expiresAt: null,
    content: '局部伴强降水和8级短时大风',
    detailAvailable: true,
    sourceUrl: 'https://example.test/warning',
    ...overrides,
  };
}

describe('weather alert transitions', () => {
  it('detects issue, content update and clearance while suppressing an identical state', () => {
    const at = '2026-08-26T00:00:00.000Z';
    expect(diffWeatherAlerts(alert().areaName, null, [alert()], at).map((item) => item.kind)).toEqual(['issued']);
    expect(diffWeatherAlerts(alert().areaName, [alert()], [alert()], at)).toEqual([]);
    expect(
      diffWeatherAlerts(alert().areaName, [alert()], [alert({ content: '正文更新' })], at).map((item) => item.kind),
    ).toEqual(['updated']);
    expect(diffWeatherAlerts(alert().areaName, [alert()], [], at).map((item) => item.kind)).toEqual(['cleared']);
  });

  it('derives a stable task id from the observed transition', () => {
    const transitions = diffWeatherAlerts(alert().areaName, null, [alert()], '2026-08-26T00:00:00.000Z');
    expect(transitionTaskId('weather', transitions)).toBe(transitionTaskId('weather', transitions));
    expect(transitionTaskId('weather', transitions)).toBe(
      transitionTaskId(
        'weather',
        transitions.map((transition) => ({ ...transition, detectedAt: '2026-08-26T00:05:00.000Z' })),
      ),
    );
    expect(transitionTaskId('weather', transitions)).toMatch(/^weather-alert-[a-f0-9]{24}$/);
  });

  it('recognizes a unique replacement bulletin as a continuing warning', () => {
    const before = alert({ level: '黄色', notificationSent: true });
    const after = alert({ identifier: 'replacement', file: 'replacement.html', level: '橙色' });
    const changes = diffWeatherAlerts(before.areaName, [before], [after], '2026-09-14T12:00:00Z');
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: 'updated',
      previous: { identifier: 'warning-1' },
      current: { identifier: 'replacement', notificationSent: true },
    });
  });

  it('does not guess a replacement when multiple bulletins could match', () => {
    const before = [alert(), alert({ identifier: 'second', file: 'second' })];
    const changes = diffWeatherAlerts(
      alert().areaName,
      before,
      [alert({ identifier: 'new', file: 'new' })],
      '2026-09-14T12:00:00Z',
    );
    expect(changes.map((t) => t.kind)).toEqual(['issued', 'cleared', 'cleared']);
  });
});

describe('message ids and source times', () => {
  it('ignores source times, so adding them changes no id and no comparison', () => {
    const timed = alert({
      sourceTimes: { issued: '2026-08-26T05:52:00Z', effective: null, ends: null, expires: '2026-08-26T08:00:00Z' },
    });
    expect(diffWeatherAlerts('南沙区', [alert()], [timed], '2026-08-26T06:00:00Z')).toEqual([]);
    const plain = diffWeatherAlerts('南沙区', null, [alert()], '2026-08-26T06:00:00Z');
    const withTimes = diffWeatherAlerts('南沙区', null, [timed], '2026-08-26T06:00:00Z');
    expect(transitionTaskId('weather', withTimes)).toBe(transitionTaskId('weather', plain));
  });
});
