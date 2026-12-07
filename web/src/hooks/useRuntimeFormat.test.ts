import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it } from 'vitest';
import { translationResources } from '../../../src/shared/i18n/resources';
import { useRuntimeFormat } from './useRuntimeFormat';

describe('runtime locale formatting', () => {
  it('changes language without shifting legacy UTC instants or hiding invalid data', async () => {
    const engine = i18next.createInstance();
    await engine.init({ resources: translationResources, lng: 'zh-CN' });
    const { result } = renderHook(() => useRuntimeFormat(), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(I18nextProvider, { i18n: engine }, children),
    });
    const stamp = '2026-09-05 09:59:00';
    const now = Date.parse('2026-09-05T10:00:00Z');
    expect(result.current.relative(stamp, now)).toBe('1 分钟前');
    expect(result.current.absolute(stamp)).toBe(result.current.absolute('2026-09-05T09:59:00Z'));
    await act(() => engine.changeLanguage('en'));
    expect(result.current.relative(stamp, now)).toBe('1 minute ago');
    expect(result.current.relative(stamp, now + 60_000)).toBe('2 minutes ago');
    expect(result.current.absolute(stamp)).toBe(
      new Date('2026-09-05T09:59:00Z').toLocaleString('en', { hour12: false }),
    );
    expect(result.current.number(12000)).toBe('12,000');
    for (const [locale, estimated] of [
      ['zh-CN', '约 $0.0098'],
      ['en', 'about $0.0098'],
    ] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(result.current.cost(1.005)).toBe('$1.00');
      expect(result.current.cost(0.0098, true)).toBe(estimated);
      expect(result.current.cost(null)).toBe('—');
      expect(result.current.compact(1500)).toBe('1.5K');
      expect(result.current.exact(12000)).toBe('12,000');
      expect(result.current.shanghai('2026-09-08T18:08:18.000Z')).toContain('02:08');
    }
    for (const format of [
      result.current.relative,
      result.current.absolute,
      result.current.shortDate,
      result.current.when,
    ]) {
      expect(format('malformed timestamp')).toBe('malformed timestamp');
      expect(format(null)).toBe('—');
    }
  });
});
