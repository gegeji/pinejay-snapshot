import { describe, expect, it } from 'vitest';

import type { EventView } from '../types-events';
import { runtimeEventCopy, runtimeEventFingerprint } from './runtime-event-copy';
import { webI18n } from '../i18n';
import { renderMessage } from '../../../src/shared/i18n/render';
import { readableKind } from './format';

function event(kind: string, detail: Record<string, unknown>, summary = 'machine generated summary'): EventView {
  return {
    id: 'evt-1',
    kind,
    severity: 'warn',
    occurredAt: '2026-07-15T13:30:00Z',
    agentGroupId: 'talk_agent',
    sessionId: 'sess-1',
    taskId: null,
    causationId: null,
    summary,
    detail,
  };
}

describe('runtimeEventCopy', () => {
  it('describes stalled check findings in the interface language instead of the stored English summary', async () => {
    const stalled = event(
      'chronicle.finding-case-stalled',
      { reason: 'review-backlog', count: 4, oldestAgeHours: 7 },
      '4 check findings have waited 7h for review by the other model',
    );
    expect(runtimeEventCopy(stalled).headline).toBe('4 条核查发现在等另一个模型复核，最早的已等待 7 小时');
    expect(runtimeEventCopy(stalled).explanation).toBe('核查发现长时间等不到复核');
    const previousLocale = webI18n.language;
    try {
      await webI18n.changeLanguage('en');
      const m = (ref: Parameters<typeof renderMessage>[1]) => renderMessage(webI18n, ref);
      expect(runtimeEventCopy(stalled, m).headline).not.toContain('check findings have waited');
      expect(
        runtimeEventCopy(event('chronicle.finding-case-stalled', { reason: 'daily-limit', count: 2 }), m).headline,
      ).toContain('2');
    } finally {
      await webI18n.changeLanguage(previousLocale);
    }
  });

  it('localizes display while default copy and event fingerprints retain their Chinese contract', async () => {
    const value = event('aggregator.error-streak', { seriesId: 'series/raw', streakN: 1 });
    const previousLocale = webI18n.language;
    const fingerprint = runtimeEventFingerprint(value);
    try {
      await webI18n.changeLanguage('en');
      const m = (ref: Parameters<typeof renderMessage>[1]) => renderMessage(webI18n, ref);
      expect(runtimeEventCopy(value, m).explanation).toBe('Series "series/raw" ended with errors in the last 1 run.');
      expect(runtimeEventCopy(value).explanation).toBe('系列"series/raw"最近 1 次运行都以错误结束。');
      expect(runtimeEventFingerprint(value)).toBe(fingerprint);
      expect(webI18n.language).toBe('en');
      expect(readableKind('agent.sdk-error', m)).toBe('Agent: SDK error');
      expect(readableKind('agent.sdk-error')).toBe('Agent：SDK 错误');
      expect(readableKind('custom.raw-kind', m)).toBe('custom: raw kind');
      expect(readableKind('raw-kind', m)).toBe('raw-kind');
      const raw = event('agent.mcp-tool-error', { tool: 'tool/raw', exceptionMessage: '原始诊断' }, '原始标题');
      expect(runtimeEventCopy(raw, m).headline).toBe('原始标题');
      expect(raw.detail.exceptionMessage).toBe('原始诊断');
      expect(runtimeEventCopy(event('delivery.retry-scheduled', { attempts: 1 }), m).explanation).toContain(
        '1 attempt.',
      );
      expect(runtimeEventCopy(event('delivery.retry-scheduled', { attempts: 3 }), m).explanation).toContain(
        '3 attempts.',
      );
    } finally {
      await webI18n.changeLanguage(previousLocale);
    }
  });
  it('explains delivery retries without exposing the machine summary', () => {
    const copy = runtimeEventCopy(event('delivery.retry-scheduled', { attempts: 3 }));
    expect(copy.headline).toBe('消息发送失败，已安排重试');
    expect(copy.explanation).toContain('3 次');
    expect(copy.impact).toContain('尚未收到');
  });

  it('distinguishes a likely OOM container exit', () => {
    const copy = runtimeEventCopy(event('container.exited', { code: 137, oomSuspected: true }));
    expect(copy.headline).toContain('内存不足');
    expect(copy.recommendation).toContain('内存占用');
  });

  it('makes an uncaught observability write failure explicit', () => {
    const copy = runtimeEventCopy(
      event('observability.event-write-failed', { originalKind: 'agent.sdk-error', error: 'uncaught exception' }),
    );
    expect(copy.headline).toContain('未捕获异常');
    expect(copy.impact).toContain('证据链');
  });

  it('recognizes an uncaught failure recorded only in the event summary', () => {
    const copy = runtimeEventCopy(
      event(
        'observability.event-write-failed',
        { originalKind: 'agent.sdk-error' },
        'uncaught exception (host kept alive)',
      ),
    );
    expect(copy.headline).toContain('未捕获异常');
  });

  it.each([
    ['routing.adapter-failed', { op: 'send' }, '频道适配器发送失败'],
    ['agent.sdk-error', { classification: 'auth' }, 'Agent 模型请求失败'],
    ['agent.review-fork-failed', { errorMessage: 'login expired' }, '认证问题'],
    ['schedule.recurrence-compute-failed', {}, '下次执行时间计算失败'],
    ['security.mount-denied', {}, '目录挂载被安全策略拒绝'],
    ['security.unauthorized-clicker', {}, '审批操作被拒绝'],
    ['observability.snapshot-parse-error', {}, '运行快照有记录无法解析'],
  ])('gives %s an operator-facing diagnosis', (kind, detail, expected) => {
    const copy = runtimeEventCopy(event(kind, detail));
    expect(copy.headline).toContain(expected);
    expect(copy.impact).toBeTruthy();
    expect(copy.recommendation).toBeTruthy();
  });

  it('treats a completed review as a typed, verifiable outcome', () => {
    const copy = runtimeEventCopy(
      event('agent.review-fork-completed', {
        status: 'ok',
        verdict: 'pending_approval',
        stagedCount: 2,
        approvalReceiptIds: ['rwstg-1', 'rwstg-2'],
      }),
    );
    expect(copy.headline).toBe('复盘已完成');
    expect(copy.explanation).toContain('待审批回执');
    expect(copy.recommendation).toContain('审批');
  });

  it('refuses to call a review successful without a durable receipt', () => {
    const copy = runtimeEventCopy(event('agent.review-fork-completed', { verdict: 'changed', appliedCount: 0 }));
    expect(copy.headline).toContain('缺少核验回执');
    expect(copy.impact).toContain('不能');
  });

  it('treats a partial-status review with real appliedCount as applied through the write checks', () => {
    const copy = runtimeEventCopy(
      event('agent.review-fork-completed', { status: 'partial', verdict: 'changed', appliedCount: 1 }),
    );
    expect(copy.headline).toBe('复盘已完成');
    expect(copy.explanation).toContain('写入检查');
    expect(copy.explanation).not.toContain('验证');
    expect(copy.recommendation).not.toContain('无需处理');
    expect(copy.headline).not.toContain('缺少核验回执');
  });

  it.each([
    ['agent.unknown-destination', { toName: 'laura' }, '目的地"laura"未注册'],
    ['agent.no-message-blocks', {}, '缺少可投递的消息内容'],
    ['task.outcome', { empty: true, seriesId: 'feed_intel.hourly_score' }, '空跑'],
    ['aggregator.silent-streak', { seriesId: 'feed_intel.hourly_score', streakN: 3 }, '连续多次空跑'],
    ['aggregator.error-streak', { seriesId: 'feed_intel.hourly_score', streakN: 3 }, '连续多次出错'],
    ['observability.accept-probe-failed', { portName: 'runtime-board', consecutiveFailures: 4 }, '自检连续失败'],
  ])('gives %s a Chinese headline, never the raw English summary', (kind, detail, expected) => {
    const copy = runtimeEventCopy(event(kind, detail));
    expect(copy.headline).toContain(expected);
    expect(copy.headline).not.toBe('machine generated summary');
  });

  it('marks a permanent-cancel caused by exhausted retries distinctly from other cancellation reasons', () => {
    const exceeded = runtimeEventCopy(event('delivery.permanent-cancelled', { reason: 'attempts-exceeded' }));
    expect(exceeded.headline).toContain('重试次数已用尽');

    const other = runtimeEventCopy(event('delivery.permanent-cancelled', { reason: 'unroutable' }));
    expect(other.headline).toBe('消息发送失败，已停止自动重试');
    expect(other.headline).not.toContain('重试次数已用尽');
  });
});

it('rerenders the actual runtime event consumer in one mount while retaining event facts and retry uncertainty', async () => {
  const { createElement } = await import('react');
  const { render, screen, act } = await import('@testing-library/react');
  const { I18nextProvider } = await import('react-i18next');
  const { default: i18next } = await import('i18next');
  const { useMessage } = await import('../i18n');
  const { problemCopyResources } = await import('../../../src/shared/i18n/problem-copy');
  const { translationResources } = await import('../../../src/shared/i18n/resources');
  const engine = i18next.createInstance();
  await engine.init({
    resources: Object.fromEntries(
      Object.entries(problemCopyResources).map(([locale, bundle]) => [
        locale,
        {
          translation: {
            ...translationResources[locale === 'zh-CN' ? 'zh-CN' : 'en'].translation,
            ...bundle.translation,
          },
        },
      ]),
    ),
    lng: 'zh-CN',
    fallbackLng: false,
    interpolation: { escapeValue: false },
  });
  const value = event('agent.sdk-error', {
    classification: 'network',
    retryInFlight: true,
    rawMessage: 'synthetic SDK diagnostic <raw>',
  });
  const before = structuredClone(value);
  const fingerprint = runtimeEventFingerprint(value);
  function Consumer() {
    const copy = runtimeEventCopy(value, useMessage());
    return createElement(
      'section',
      null,
      createElement('p', { 'data-testid': 'impact' }, copy.impact),
      createElement('p', { 'data-testid': 'recommendation' }, copy.recommendation),
      createElement('pre', null, String(value.detail.rawMessage)),
    );
  }
  const view = render(createElement(I18nextProvider, { i18n: engine }, createElement(Consumer)));
  const paragraph = screen.getByTestId('impact');
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
    await act(() => engine.changeLanguage(locale));
    expect(screen.getByTestId('impact')).toBe(paragraph);
    expect(paragraph).toHaveTextContent(problemCopyResources[locale].translation.problemCopy.sdkError.impact);
    expect(screen.getByTestId('recommendation')).toHaveTextContent(
      problemCopyResources[locale].translation.problemCopy.sdkError.recommendation.other,
    );
    expect(screen.getByText('synthetic SDK diagnostic <raw>')).toBeVisible();
    expect(value).toEqual(before);
    expect(runtimeEventFingerprint(value)).toBe(fingerprint);
  }
  view.unmount();
});

describe('runtime four-language event projection', () => {
  it('keeps evidence and fingerprints stable while translating counts and uncertain diagnoses', async () => {
    const { default: i18next } = await import('i18next');
    const { runtimeResources } = await import('../../../src/shared/i18n/runtime-copy');
    const { translationResources } = await import('../../../src/shared/i18n/resources');
    const engine = i18next.createInstance();
    await engine.init({
      resources: { ...translationResources, 'zh-HK': runtimeResources['zh-HK'], ja: runtimeResources.ja },
      lng: 'zh-CN',
      fallbackLng: 'zh-CN',
      interpolation: { escapeValue: false },
    });
    const values = [
      event('agent.unknown-destination', { toName: 'raw/<目的地>', path: '/raw/path' }),
      event('container.exited', { code: 137, oomSuspected: true }),
      event('agent.review-fork-failed', { status: 'timeout', errorMessage: 'deadline' }),
      event('agent.review-fork-failed', { errorMessage: 'invalid authentication' }),
      event('schedule.task-reset-with-backoff', { claimAgeMs: 0 }),
      event('agent.mcp-tool-error', { tool: 'raw/tool', exceptionMessage: '原始診断 / raw' }, '原始標題 / raw'),
      event('future.unknown', { state: 'unknown' }, '原始未知狀態 / unknown'),
    ];
    const before = structuredClone(values);
    const fingerprints = values.map(runtimeEventFingerprint);
    const missing: string[] = [];
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await engine.changeLanguage(locale);
      const m = (reference: Parameters<typeof renderMessage>[1]) =>
        renderMessage(engine, reference, (key) => {
          if (key.startsWith('runtime')) missing.push(key);
        });
      expect(runtimeEventCopy(values[0], m).headline).toContain('raw/<目的地>');
      expect(runtimeEventCopy(values[1], m).explanation).toContain('137');
      expect(runtimeEventCopy(values[2], m).headline).toBe(m({ key: 'runtimeCopy.reviewFailedHeadline', params: {} }));
      expect(runtimeEventCopy(values[3], m).headline).toBe(m({ key: 'runtimeCopy.reviewAuthHeadline', params: {} }));
      expect(runtimeEventCopy(values[4], m).headline).toBe(m({ key: 'runtimeCopy.taskResetHeadline', params: {} }));
      expect(runtimeEventCopy(values[5], m).headline).toBe('原始標題 / raw');
      expect(runtimeEventCopy(values[6], m)).toEqual({ headline: '原始未知狀態 / unknown' });
      expect(runtimeEventCopy(values[1], m).headline).toMatch(
        { 'zh-CN': /疑似/, en: /may/, 'zh-HK': /可能/, ja: /可能性/ }[locale],
      );
      for (const n of [0, 1, 2, 12000]) {
        if (n > 0)
          expect(
            runtimeEventCopy(event('delivery.retry-scheduled', { attempts: n }), m).explanation?.replaceAll(',', ''),
          ).toContain(String(n));
        if (n > 0)
          expect(
            runtimeEventCopy(
              event('observability.accept-probe-failed', { consecutiveFailures: n }),
              m,
            ).explanation?.replaceAll(',', ''),
          ).toContain(String(n));
        const copy = runtimeEventCopy(event('aggregator.error-streak', { seriesId: 'series/raw', streakN: n }), m);
        expect(copy.explanation).toContain('series/raw');
        if (n > 0) expect(copy.explanation?.replaceAll(',', '')).toContain(String(n));
      }
    }
    expect(missing).toEqual([]);
    expect(values).toEqual(before);
    expect(values.map(runtimeEventFingerprint)).toEqual(fingerprints);
  });
});
