import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  formatAbsoluteCN,
  formatRelativeTimeCN,
  formatShortDateCN,
  formatWhen,
  remainingDaysLabel,
  parseRuntimeTimestamp,
  readableKind,
  relativeCalendarDayLabel,
} from './format';
import { message } from '../../../src/shared/i18n/messages';
import { renderMessage } from '../../../src/shared/i18n/render';
import { webI18n } from '../i18n';
import { ALL_KINDS } from '../../../src/shared/contracts/shared/runtime-event-kinds';

describe('runtime timestamp normalization', () => {
  it('formats older English dates without a Chinese weekday or mixed numeric date order', () => {
    const old = '2025-01-02 12:34:56';
    const date = parseRuntimeTimestamp(old)!;
    const now = new Date('2026-09-05T10:00:00Z');
    const expectedDate = date.toLocaleDateString('en', { year: 'numeric', month: 'short', day: 'numeric' });
    const expectedTime = date.toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hour12: false });
    expect(formatWhen(old, now, 'en')).toBe(`${expectedDate} ${expectedTime}`);
  });
  it('treats legacy SQLite datetime strings as UTC', () => {
    expect(parseRuntimeTimestamp('2026-07-16 14:55:07')?.toISOString()).toBe('2026-07-16T14:55:07.000Z');
    expect(parseRuntimeTimestamp('2026-07-16T14:55:07.573')?.toISOString()).toBe('2026-07-16T14:55:07.573Z');
  });

  it('preserves explicit zones and malformed-value visibility', () => {
    expect(parseRuntimeTimestamp('2026-07-16T14:55:07+02:00')?.toISOString()).toBe('2026-07-16T12:55:07.000Z');
    expect(parseRuntimeTimestamp('not-a-time')).toBeNull();
    expect(formatAbsoluteCN('not-a-time')).toBe('not-a-time');
  });
});

describe('relativeCalendarDayLabel', () => {
  const originalTZ = process.env.TZ;

  beforeEach(() => {
    process.env.TZ = 'Asia/Shanghai';
  });

  afterEach(() => {
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  });

  it('reads a legacy zone-less created_at as UTC, not the viewer local wall clock', () => {
    const now = new Date('2026-07-16T00:00:00.000Z');
    expect(relativeCalendarDayLabel('2026-07-15 23:00:00', now)).toBe('今天');
  });

  it('labels a phrase saved late last night as 昨天, not 今天, when viewed early this morning', () => {
    const now = new Date('2026-07-16T00:00:00.000Z');
    const lateLastNight = '2026-07-15T15:00:00.000Z';
    expect(relativeCalendarDayLabel(lateLastNight, now)).toBe('昨天');
  });

  it('falls back to an absolute local date once a week has passed', () => {
    const now = new Date('2026-07-16T00:00:00.000Z');
    const twoWeeksAgo = '2026-07-01T02:00:00.000Z';
    expect(relativeCalendarDayLabel(twoWeeksAgo, now)).toBe('2026-07-01');
  });
});

describe('compact Problems-list timestamps', () => {
  it('keeps recency relative and first-seen dates short', () => {
    const now = Date.parse('2026-09-05T10:00:00.000Z');
    expect(formatRelativeTimeCN('2026-09-05T09:58:00.000Z', now)).toBe('2 分钟前');
    expect(formatRelativeTimeCN('2026-09-04T08:00:00.000Z', now)).toBe('1 天前');
    expect(formatShortDateCN('2026-08-16T12:21:43.000Z')).toBe('08-16');
  });
});

describe('remainingDaysLabel', () => {
  const now = Date.parse('2026-09-12T00:00:00.000Z');

  it('keeps ceil rounding for one and multiple days, and reports the expiry boundary', () => {
    expect(remainingDaysLabel('2026-09-12T00:30:00.000Z', now)).toBe('1 天以内');
    expect(remainingDaysLabel('2026-09-13T00:00:01.000Z', now)).toBe('约 2 天');
    expect(remainingDaysLabel('2026-09-12T00:00:00.000Z', now)).toBe('已到期');
    const en = (reference: Parameters<typeof renderMessage>[1]) => renderMessage(webI18n, reference, undefined, 'en');
    expect(
      en(
        message('groups.detail.issueSilencedRemaining', {
          remaining: remainingDaysLabel('2026-09-12T00:00:00.000Z', now, en),
        }),
      ),
    ).toBe('Silence remaining: Expired');
  });
});

describe('readableKind', () => {
  it.each(['zh-CN', 'en'] as const)('covers every registered kind with explicit %s resources', (locale) => {
    for (const kind of ALL_KINDS) {
      const keys: string[] = [];
      const label = readableKind(kind, (reference) => {
        keys.push(reference.key);
        expect(webI18n.exists(reference.key, { lng: locale, fallbackLng: false }), reference.key).toBe(true);
        const text = renderMessage(webI18n, reference, undefined, locale);
        expect(text.trim().length, reference.key).toBeGreaterThan(0);
        expect(text, reference.key).not.toBe(reference.key);
        return text;
      });
      const [scope, action] = kind.split('.');
      expect(keys, kind).toEqual([
        `runtimeKinds.scope.${scope}`,
        `runtimeKinds.action.${action}`,
        'runtimeKinds.joined',
      ]);
      expect(label).not.toContain('·');
    }
  });

  it('preserves the fallback for unknown scopes, actions and undotted kinds', () => {
    expect(readableKind('future.new-action')).toBe('future：new action');
    expect(readableKind('agent.new-action')).toBe('Agent：new action');
    expect(readableKind('future.started')).toBe('future：开始');
    expect(readableKind('unknown')).toBe('unknown');
    expect(readableKind('')).toBe('');
  });

  it.each([
    ['agent.mcp-tool-error', 'Agent：工具调用失败'],
    ['agent.mcp-tool-succeeded', 'Agent：工具调用成功'],
    ['delivery.retry-scheduled', '投递：计划重试'],
    ['routing.adapter-failed', '路由：适配器失败'],
    ['container.heartbeat-stale', '容器：心跳过期'],
    ['email.fetch-stale', '邮件：抓取停止'],
    ['email.fetch-completed', '邮件：完成一轮抓取'],
    ['email.fetch-recovered', '邮件：抓取告警已解除'],
  ])('localizes %s', (kind, label) => {
    expect(readableKind(kind)).toBe(label);
  });

  it.each([
    ['aggregator.daily-summary', '聚合器：每日汇总'],
    ['aggregator.error-streak', '聚合器：连续错误'],
    ['aggregator.silent-streak', '聚合器：连续静默'],
    ['attachment.gc', '附件：垃圾回收'],
    ['chronicle.applied', 'Chronicle：已应用'],
    ['delivery.test-captured', '投递：测试捕获'],
    ['inbound.journal-write-failed', '入站：日志写入失败'],
    ['inbound.replay-dead-letter', '入站：重放死信'],
    ['inbound.route-failed', '入站：分发失败，等待重试'],
    ['inbound.route-recovered', '入站：重试后已分发'],
    ['observability.accept-probe-failed', '观测：接入探测失败'],
    ['schedule.recurrence-compute-failed', '调度：周期计算失败'],
    ['schedule.task-failed-after-max-retries', '调度：重试耗尽后失败'],
    ['schedule.task-reset-with-backoff', '调度：已重置并安排退避重试'],
    ['self-mod.install-failed', '自修改：安装失败'],
    ['self-mod.rebuild-failed', '自修改：重建失败'],
    ['task.outcome', '任务：结果'],
  ])('localizes the previously-unlabeled live kind %s', (kind, label) => {
    expect(readableKind(kind)).toBe(label);
  });

  it('localizes maintenance.skill-gc instead of leaking the raw kind', () => {
    expect(readableKind('maintenance.skill-gc')).toBe('维护：Skill 保留检查');
  });

  it.each([
    ['agent.unknown-destination', 'Agent：目的地未注册'],
    ['agent.no-message-blocks', 'Agent：缺少消息块'],
  ])('localizes the dedicated kind %s split out of the event-write-failed carrier', (kind, label) => {
    expect(readableKind(kind)).toBe(label);
  });
});

describe('isolated four-language kind formatting', () => {
  it('formats every live kind in each locale while preserving unknown machine values', async () => {
    const { default: i18next } = await import('i18next');
    const { runtimeResources } = await import('../../../src/shared/i18n/runtime-copy');
    const engine = i18next.createInstance();
    await engine.init({ resources: runtimeResources, lng: 'zh-CN', fallbackLng: false });
    const missing: string[] = [];
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
      await engine.changeLanguage(locale);
      const m = (reference: Parameters<typeof renderMessage>[1]) =>
        renderMessage(engine, reference, (key) => missing.push(key));
      for (const kind of ALL_KINDS) {
        const label = readableKind(kind, m);
        expect(label).not.toContain('·');
        expect(label).not.toContain('runtimeKinds.');
      }
      expect(readableKind('future.raw-action', m)).toBe(locale === 'en' ? 'future: raw action' : 'future：raw action');
      expect(readableKind('raw/<id>', m)).toBe('raw/<id>');
    }
    expect(missing).toEqual([]);
  });
});

describe('group format consumers in four languages', () => {
  it('keeps exact expiry and 24-hour boundaries and category machine values', async () => {
    const { default: i18next } = await import('i18next');
    const { groupCopyResources } = await import('../../../src/shared/i18n/group-copy');
    const { renderMessage } = await import('../../../src/shared/i18n/render');
    const { remainingDaysLabel, groupCategoryLabel } = await import('./format');
    const engine = i18next.createInstance();
    await engine.init({ resources: groupCopyResources, lng: 'zh-CN', fallbackLng: false });
    const gaps: string[] = [];
    const m = (reference: Parameters<typeof renderMessage>[1]) =>
      renderMessage(engine, reference, (key) => gaps.push(key));
    const now = Date.parse('2026-08-01T00:00:00Z');
    const at = (ms: number) => new Date(now + ms).toISOString();
    const day = 86400000;
    for (const [locale, expired, withinDay, aboutTwo, category] of [
      ['zh-CN', '已到期', '1 天以内', '约 2 天', '教学'],
      ['en', 'Expired', 'Within 1 day', 'About 2 days', 'Teaching'],
      ['zh-HK', '已到期', '1 日內', '約 2 日', '教學'],
      ['ja', '期限切れ', '1日以内', '約2日', '教育'],
    ]) {
      await engine.changeLanguage(locale);
      expect(remainingDaysLabel(at(-1), now, m)).toBe(expired);
      expect(remainingDaysLabel(at(0), now, m)).toBe(expired);
      expect(remainingDaysLabel(at(1), now, m)).toBe(withinDay);
      expect(remainingDaysLabel(at(day), now, m)).toBe(withinDay);
      expect(remainingDaysLabel(at(day + 1), now, m)).toBe(aboutTwo);
      expect(groupCategoryLabel('teaching', m)).toBe(category);
    }
    expect(gaps).toEqual([]);
  });
});
