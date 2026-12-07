import { semanticCopyDefinitions, semanticCopyResources } from '../../src/shared/i18n/semantic-copy';
import { eventDetailDefinitions, eventDetailResources } from '../../src/shared/i18n/event-detail-copy';
import { passkeysCopyDefinitions, passkeysResources } from '../../src/shared/i18n/passkeys-copy';
import { serverLoginDefinitions, serverLoginResources } from '../../src/shared/i18n/server-login-copy';
import { shellDefinitions, shellPluralParameters, shellResources } from '../../src/shared/i18n/shell-copy';
import type { MessageKey, MessageRef } from '../../src/shared/i18n/messages';
import i18next from 'i18next';
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createElement, useMemo } from 'react';
import { I18nextProvider } from 'react-i18next';
import { formatDateTime, formatNumber, pseudoLocalize } from '../../src/shared/i18n/format';
import { legacyMessage, message, rawMessage } from '../../src/shared/i18n/messages';
import { renderDisplayMessage, renderLegacyMessage, renderMessage } from '../../src/shared/i18n/render';
import { translationResources } from '../../src/shared/i18n/resources';
import {
  i18nMissingTranslationEvent,
  initialLocale,
  localeStorageKey,
  saveLocale,
  useMessage,
  useLegacyMessage,
} from './i18n';

async function translator(locale: 'zh-CN' | 'en') {
  const instance = i18next.createInstance();
  await instance.init({ resources: translationResources, lng: locale, fallbackLng: 'zh-CN' });
  return instance;
}

function MessageProbe() {
  const renderMessage = useMessage();
  return createElement('output', null, renderMessage(message('problems.title', {})));
}

describe('i18n foundation', () => {
  it('renders nine audit counters for 0/1/2 using native four-locale plurals', async () => {
    const { memoryAuditsCopyResources } = await import('../../src/shared/i18n/memory-audits-copy');
    const engine = i18next.createInstance();
    await engine.init({ resources: memoryAuditsCopyResources, lng: 'en', fallbackLng: false });
    for (const locale of ['en', 'zh-CN', 'zh-HK', 'ja'] as const) {
      await engine.changeLanguage(locale);
      for (const n of [0, 1, 2]) {
        const one = n === 1;
        const expected =
          locale === 'en'
            ? [
                `${n} ${one ? 'submission outside tasks is' : 'submissions outside tasks are'} disclosed separately from audit runs`,
                `${n} ${one ? 'non-run task cannot enter the window verdict and is' : 'non-run tasks cannot enter the window verdict and are'} disclosed separately`,
                `Evidence: ${n} ${one ? 'item' : 'items'}`,
                `Show ${n} more evidence ${one ? 'item' : 'items'}`,
                `Expand ${n} more loaded ${one ? 'message' : 'messages'}`,
                `Query ${n} ${one ? 'field' : 'fields'} in records`,
                `, limited to ${n} ${one ? 'record' : 'records'}`,
                `${n} investigation ${one ? 'step' : 'steps'}`,
                `${n} ${one ? 'item' : 'items'}`,
              ]
            : locale === 'zh-CN'
              ? [
                  `${n} 个任务外提交不属于核查运行，单独披露`,
                  `${n} 个非运行任务无法纳入窗口判决，单独披露`,
                  `证据 ${n} 条`,
                  `显示其余 ${n} 条证据`,
                  `展开其余 ${n} 条已读取消息`,
                  `查询 records 表的 ${n} 个字段`,
                  `，限定 ${n} 条记录`,
                  `${n} 个调查步骤`,
                  `${n} 项`,
                ]
              : locale === 'zh-HK'
                ? [
                    `${n} 個任務外提交不屬於核查執行，另行披露`,
                    `${n} 個非執行任務無法納入窗口判定，另行披露`,
                    `證據 ${n} 項`,
                    `顯示其餘 ${n} 項證據`,
                    `展開其餘 ${n} 則已讀取訊息`,
                    `查詢 records 資料表的 ${n} 個欄位`,
                    `，限於 ${n} 筆記錄`,
                    `${n} 個調查步驟`,
                    `${n} 項`,
                  ]
                : [
                    `タスク外の提出${n}件を監査の実行とは別に表示`,
                    `実行に該当しないタスク${n}件を集計期間の判定とは別に表示`,
                    `証拠 ${n}件`,
                    `残り${n}件の証拠を表示`,
                    `読み込み済みの残り${n}件のメッセージを展開`,
                    `recordsテーブルの${n}フィールドを取得`,
                    `、対象は${n}件のレコード`,
                    `調査手順${n}件`,
                    `${n}件`,
                  ];
        const refs = [
          message('auditUi.outsideCount', { n }),
          message('auditUi.disclosedCount', { n }),
          message('auditUi.evidenceCount', { n }),
          message('auditUi.moreEvidence', { n }),
          message('auditUi.moreMessages', { n }),
          message('auditUi.queryFields', { n, table: 'records' }),
          message('auditUi.queryIds', { n }),
          message('auditUi.steps', { n }),
          message('auditUi.items', { n }),
        ];
        const missing: string[] = [];
        expect(refs.map((ref) => renderMessage(engine, ref, (key) => missing.push(key)))).toEqual(expected);
        expect(missing).toEqual([]);
      }
    }
  });
  it('renders the active memory pagination count with the selected language plural rules', async () => {
    const engine = await translator('en');
    for (const n of [0, 1, 2]) {
      expect(renderMessage(engine, message('memoryLibrary.more', { n }))).toBe(
        `Show earlier memories (${n} ${n === 1 ? 'entry' : 'entries'} remaining)`,
      );
    }
    await engine.changeLanguage('zh-CN');
    for (const n of [0, 1, 2]) {
      expect(renderMessage(engine, message('memoryLibrary.more', { n }))).toBe(`显示更早的记忆（剩余 ${n} 条）`);
    }
  });
  it('renders a fixed legacy locale without changing requested-language diagnostics or count rules', async () => {
    const engine = await translator('en');
    const reference = message('runtimeCopy.recentCount', { n: 1 });
    expect(renderMessage(engine, reference, undefined, 'zh-CN')).toBe('最近 1 次运行');
    expect(engine.language).toBe('en');
    expect(renderMessage(engine, reference)).toBe('the last 1 run');
    expect(renderMessage(engine, message('currentTool.seconds', { n: 1 }))).toBe('1 second');
    expect(renderMessage(engine, message('currentTool.seconds', { n: 2 }))).toBe('2 seconds');
  });
  it('renders shell count variants without plural errors or raw view identifiers', async () => {
    const engine = await translator('en');
    for (const n of [0, 1, 3]) {
      const noun = n === 1 ? 'agent' : 'agents';
      expect(renderMessage(engine, message('shell.host.healthy', { n }))).toBe(`Healthy, ${n} ${noun} running`);
      expect(renderMessage(engine, message('shell.snapshot.updatedAgo', { n }))).toBe(
        `Updated ${n} ${n === 1 ? 'second' : 'seconds'} ago`,
      );
    }
    await engine.changeLanguage('zh-CN');
    expect(renderMessage(engine, message('shell.main.view', { view: '问题' }))).toBe('Agent 运行区：问题');
  });
  it('selects singular and plural forms through each product count parameter, including legacy refs', async () => {
    const engine = await translator('en');
    for (const n of [0, 1, 3, 12000]) {
      const expected = `${n.toLocaleString('en')} ${n === 1 ? 'occurrence' : 'occurrences'}`;
      expect(renderMessage(engine, message('detail.count', { n }))).toBe(expected);
      expect(renderLegacyMessage(engine, legacyMessage('detail.count', '旧计数', { n }), () => {})).toBe(expected);
      expect(renderMessage(engine, message('action.silenceDays', { d: n }))).toBe(
        `${n.toLocaleString('en')} ${n === 1 ? 'day' : 'days'}`,
      );
      expect(renderMessage(engine, message('detail.waitingDuration', { seconds: n }))).toBe(
        `${n.toLocaleString('en')} ${n === 1 ? 'second' : 'seconds'}`,
      );
    }
    await engine.changeLanguage('zh-CN');
    expect(renderMessage(engine, message('detail.count', { n: 12000 }))).toBe('12,000 次');
  });
  it("uses the copy contract's {n} parameter while count selects locale plural rules", async () => {
    expect(renderMessage(await translator('en'), message('time.minutesAgo', { n: 1 }))).toBe('1 minute ago');
    expect(renderMessage(await translator('en'), message('time.minutesAgo', { n: 2 }))).toBe('2 minutes ago');
    expect(renderMessage(await translator('zh-CN'), message('time.minutesAgo', { n: 2 }))).toBe('2 分钟前');
  });

  it('keeps unknown historical content raw and treats interpolation as text', async () => {
    const engine = await translator('zh-CN');
    expect(renderDisplayMessage(engine, rawMessage('<legacy-error>'))).toBe('<legacy-error>');
    expect(renderMessage(engine, message('kind.container-exited', { code: 137 }))).toBe('容器异常退出（退出码 137）');
    expect(renderMessage(engine, message('kind.tool-call-failed', { tool: 'read_file' }))).toBe('read_file 调用失败');
  });

  it('uses saved browser preference and otherwise defaults to Chinese', () => {
    const storage = new Map<string, string>();
    const saved = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    };
    saveLocale(saved, 'en');
    expect(saved.getItem(localeStorageKey)).toBe('en');
    expect(initialLocale(saved)).toBe('en');
    expect(initialLocale(null)).toBe('zh-CN');
  });

  it('preserves missing historical messages and reports their missing key', async () => {
    const engine = i18next.createInstance();
    await engine.init({ resources: translationResources, lng: 'zh-CN' });
    const reported: string[] = [];
    expect(
      renderLegacyMessage(engine, legacyMessage('legacy.no-longer-published', '旧版诊断文本'), (key) =>
        reported.push(key),
      ),
    ).toBe('旧版诊断文本');
    expect(reported).toEqual(['legacy.no-longer-published']);
  });

  it('reports a missing selected-locale resource before i18next falls back', async () => {
    const resources = structuredClone(translationResources) as any;
    delete resources.en.translation.problems.title;
    const engine = i18next.createInstance();
    await engine.init({ resources, lng: 'en', fallbackLng: 'zh-CN' });
    const reported: string[] = [];
    expect(
      renderMessage(engine, message('problems.title', {}), (key, locale) => reported.push(`${locale}:${key}`)),
    ).toBe('问题');
    expect(reported).toEqual(['en:problems.title']);
  });

  it('re-renders through useMessage after changeLanguage without exposing raw t', async () => {
    const engine = await translator('zh-CN');
    render(createElement(I18nextProvider, { i18n: engine }, createElement(MessageProbe)));
    expect(screen.getByText('问题')).toBeTruthy();
    await act(() => engine.changeLanguage('en'));
    expect(screen.getByText('Problems')).toBeTruthy();
  });

  it('reports a missing whole selected-language bundle through the normal hook', async () => {
    const engine = i18next.createInstance();
    await engine.init({ resources: { 'zh-CN': translationResources['zh-CN'] }, lng: 'en', fallbackLng: 'zh-CN' });
    const gaps: Array<{ key: string; locale: string }> = [];
    const onGap = (event: Event) => gaps.push((event as CustomEvent<{ key: string; locale: string }>).detail);
    window.addEventListener(i18nMissingTranslationEvent, onGap);
    try {
      render(createElement(I18nextProvider, { i18n: engine }, createElement(MessageProbe)));
      expect(screen.getByText('问题')).toBeTruthy();
      expect(gaps).toEqual([{ key: 'problems.title', locale: 'en' }]);
    } finally {
      window.removeEventListener(i18nMissingTranslationEvent, onGap);
    }
  });

  it('renders legacy plural keys through native count selection', async () => {
    const engine = await translator('en');
    const reported: string[] = [];
    expect(
      renderLegacyMessage(engine, legacyMessage('time.minutesAgo', 'legacy-minutes', { n: 2 }), (key, locale) =>
        reported.push(`${locale}:${key}`),
      ),
    ).toBe('2 minutes ago');
    expect(reported).toEqual([]);
  });

  it('formats viewer values through Intl and supports visible pseudo-localization', () => {
    const date = new Date('2026-09-11T08:30:00.000Z');
    expect(formatNumber(12345.6, 'en')).toBe(new Intl.NumberFormat('en').format(12345.6));
    expect(formatDateTime(date, 'zh-CN')).toBe(
      new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(date),
    );
    expect(pseudoLocalize('Problems')).toMatch(/^［Prøblëms］$/);
  });
});

describe('isolated Server Login four-language rendering', () => {
  it('renders all declarations without fallback and interpolates 0/1/30 minutes unchanged', async () => {
    const engine = i18next.createInstance();
    await engine.init({ resources: serverLoginResources, lng: 'zh-CN', fallbackLng: false });
    const missing: string[] = [];
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await engine.changeLanguage(locale);
      for (const [key, definition] of Object.entries(serverLoginDefinitions)) {
        const params =
          'minutes' in definition ? { minutes: 30 } : 'account' in definition ? { account: '@synthetic_user' } : {};
        const result = renderMessage(engine, { key: key as MessageKey, params } as MessageRef, (key) =>
          missing.push(key),
        );
        expect(result, locale + ':' + key).not.toBe(key);
        expect(result).not.toMatch(/{{|}}/);
      }
      for (const minutes of [0, 1, 30]) {
        const expected = {
          'zh-CN': `剩余 ${minutes} 分钟`,
          en: `${minutes} minutes remaining`,
          'zh-HK': `剩餘 ${minutes} 分鐘`,
          ja: `残り${minutes}分`,
        };
        expect(renderMessage(engine, message('serverLogin.remaining', { minutes }))).toBe(expected[locale]);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('isolated Shell four-language rendering', () => {
  it('renders every declaration with no fallback and preserves all fact parameters', async () => {
    const engine = i18next.createInstance();
    await engine.init({
      resources: shellResources,
      lng: 'zh-CN',
      fallbackLng: false,
      interpolation: { escapeValue: false },
    });
    const missing: string[] = [];
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
      await engine.changeLanguage(locale);
      for (const [key, definition] of Object.entries(shellDefinitions)) {
        for (const n of [0, 1, 2, 12000]) {
          const params = Object.fromEntries(
            Object.entries(definition).map(([name, type]) => [name, type === 'number' ? n : 'Demo-' + name]),
          );
          const result = renderMessage(engine, { key: key as MessageKey, params } as MessageRef, (key) =>
            missing.push(key),
          );
          expect(result, locale + ':' + key).not.toBe(key);
          expect(result).not.toMatch(/{{|}}/);
          for (const [name, type] of Object.entries(definition)) {
            expect(result).toContain(type === 'number' ? n.toLocaleString(locale) : 'Demo-' + name);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('uses the four real number sentences and native singular forms', async () => {
    const engine = i18next.createInstance();
    await engine.init({ resources: shellResources, lng: 'en', fallbackLng: false });
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await engine.changeLanguage(locale);
      for (const n of [0, 1, 2, 12000]) {
        const formatted = n.toLocaleString(locale);
        const expected = {
          'zh-CN': [
            '需注意，涉及 ' + formatted + ' 个智能体',
            '正常，' + formatted + ' 个智能体运行中',
            '刷新快照（' + formatted + ' 秒前更新）',
            formatted + ' 秒前更新',
            formatted + ' 分钟前',
            formatted + ' 小时前',
            formatted + ' 天前',
          ],
          en: [
            'Needs attention, ' + formatted + (n === 1 ? ' agent' : ' agents'),
            'Healthy, ' + formatted + (n === 1 ? ' agent running' : ' agents running'),
            'Refresh snapshot (updated ' + formatted + (n === 1 ? ' second ago)' : ' seconds ago)'),
            'Updated ' + formatted + (n === 1 ? ' second ago' : ' seconds ago'),
            formatted + (n === 1 ? ' minute ago' : ' minutes ago'),
            formatted + (n === 1 ? ' hour ago' : ' hours ago'),
            formatted + (n === 1 ? ' day ago' : ' days ago'),
          ],
          'zh-HK': [
            '需要注意，涉及 ' + formatted + ' 個智能體',
            '正常，' + formatted + ' 個智能體運行中',
            '重新整理快照（' + formatted + ' 秒前更新）',
            formatted + ' 秒前更新',
            formatted + ' 分鐘前',
            formatted + ' 小時前',
            formatted + ' 日前',
          ],
          ja: [
            '確認が必要：エージェント' + formatted + '件',
            '正常、実行中のエージェント' + formatted + '件',
            'スナップショットを更新（' + formatted + '秒前に更新）',
            formatted + '秒前に更新',
            formatted + '分前',
            formatted + '時間前',
            formatted + '日前',
          ],
        };
        expect(
          Object.keys(shellPluralParameters).map((key) =>
            renderMessage(engine, { key: key as MessageKey, params: { n } } as MessageRef),
          ),
        ).toEqual(expected[locale]);
      }
    }
  });
});

describe('isolated Passkeys four-language rendering', () => {
  it('renders all Passkeys declarations without fallback and preserves every fact parameter', async () => {
    const engine = i18next.createInstance();
    await engine.init({
      resources: passkeysResources,
      lng: 'zh-CN',
      fallbackLng: false,
      interpolation: { escapeValue: false },
    });
    const missing: string[] = [];
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
      await engine.changeLanguage(locale);
      for (const [key, definition] of Object.entries(passkeysCopyDefinitions)) {
        for (const remaining of [0, 1, 2, 12000]) {
          const params = Object.fromEntries(
            Object.entries(definition).map(([name, type]) => [
              name,
              type === 'number' ? remaining : 'Demo-<' + name + '>',
            ]),
          );
          const result = renderMessage(engine, { key: key as MessageKey, params } as MessageRef, (key) =>
            missing.push(key),
          );
          expect(result, locale + ':' + key).not.toBe(key);
          expect(result).not.toMatch(/{{|}}/);
          for (const value of Object.values(params)) expect(result).toContain(String(value));
        }
      }
      expect(renderMessage(engine, message('passkeys.devices.unavailableDetail', {}))).toContain(
        'NANOCLAW_DASHBOARD_PUBLIC_ORIGIN',
      );
      expect(renderMessage(engine, message('passkeys.devices.unavailableDetail', {}))).toContain(
        'NANOCLAW_DASHBOARD_PUBLIC_PORT',
      );
    }
    expect(missing).toEqual([]);
  });
});

describe('isolated runtime four-language rendering', () => {
  it('renders every declaration and parameter with fallback disabled, including all plural categories', async () => {
    const { runtimeCopyDefinitions, runtimeKindDefinitions, runtimeResources } =
      await import('../../src/shared/i18n/runtime-copy');
    const engine = i18next.createInstance();
    await engine.init({
      resources: runtimeResources,
      lng: 'zh-CN',
      fallbackLng: false,
      interpolation: { escapeValue: false },
    });
    const missing: string[] = [];
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
      await engine.changeLanguage(locale);
      for (const [key, definition] of Object.entries({ ...runtimeCopyDefinitions, ...runtimeKindDefinitions })) {
        for (const n of [0, 1, 2, 12000]) {
          const params = Object.fromEntries(
            Object.entries(definition).map(([name, type]) => [name, type === 'number' ? n : 'raw/<' + name + '>']),
          );
          const result = renderMessage(engine, { key: key as MessageKey, params } as MessageRef, (key) =>
            missing.push(key),
          );
          expect(result, locale + ':' + key).not.toBe(key);
          expect(result).not.toMatch(/{{|}}/);
          for (const [name, type] of Object.entries(definition))
            expect(
              type === 'number'
                ? result.includes(String(n)) || result.includes(n.toLocaleString(locale))
                : result.includes('raw/<' + name + '>'),
            ).toBe(true);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('runtime domain mounted evidence state', () => {
  it('preserves an open SQL detail and selected session while runtime copy changes language', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    const { runtimeResources } = await import('../../src/shared/i18n/runtime-copy');
    const { runtimeEventCopy } = await import('./lib/runtime-event-copy');
    const { EventDetailView } = await import('./components/runtime-board/EventDetailView');
    const { SessionRow } = await import('./components/runtime-board/SessionRow');
    const sql = 'SELECT resolution FROM demo_records WHERE id = "raw-id"';
    const event = {
      id: 'raw/event',
      kind: 'agent.mcp-tool-error',
      severity: 'warn' as const,
      occurredAt: '2026-10-15T00:00:00Z',
      agentGroupId: null,
      sessionId: 'session/raw',
      taskId: null,
      causationId: null,
      summary: 'raw summary',
      detail: {
        tool: 'chronicle_query',
        exceptionMessage: 'no such column: resolution',
        argsRedacted: { argv: [sql] },
      },
    };
    const session = {
      id: 'session/raw',
      agentGroupId: 'group/raw',
      displayName: '原始名稱 / raw name',
      healthStatus: 'idle' as const,
      heartbeat: { exists: false, mtime: null, stale: false },
    };
    const engine = i18next.createInstance();
    await engine.init({
      resources: { ...translationResources, 'zh-HK': runtimeResources['zh-HK'], ja: runtimeResources.ja },
      lng: 'zh-CN',
      fallbackLng: 'zh-CN',
    });
    function EvidenceProbe() {
      const m = useMessage();
      return createElement('output', null, runtimeEventCopy(event, m).explanation);
    }
    const view = render(
      createElement(
        I18nextProvider,
        { i18n: engine },
        createElement(
          'div',
          null,
          createElement(EvidenceProbe),
          createElement(EventDetailView, { event }),
          createElement(SessionRow, {
            session: session as Parameters<typeof SessionRow>[0]['session'],
            selected: true,
            onSelect: () => {},
            now: new Date('2026-10-15T00:00:00Z'),
          }),
        ),
      ),
    );
    const details = view.container.querySelector('details')!;
    await userEvent.click(details.querySelector('summary')!);
    expect(details.open).toBe(true);
    const selected = view.container.querySelector('[data-session-id="session/raw"]');
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(
        screen.getByText(runtimeResources[locale].translation.runtimeCopy.missingColumnExplanation),
      ).toBeInTheDocument();
      expect(view.container.querySelector('details')).toBe(details);
      expect(details.open).toBe(true);
      expect(details.querySelector('pre')?.textContent).toBe(sql);
      expect(view.container.querySelector('[data-session-id="session/raw"]')).toBe(selected);
      expect(selected).toHaveAttribute('aria-selected', 'true');
      expect(selected).toHaveAttribute('data-health-status', 'idle');
      expect(screen.getByText('原始名稱 / raw name')).toBeInTheDocument();
    }
  });
});

describe('groups native four-language rendering', () => {
  it('renders all declarations and all four plural contracts without fallback', async () => {
    const { groupCopyDefinitions, groupCopyResources, groupCopyPluralParameters } =
      await import('../../src/shared/i18n/group-copy');
    const engine = i18next.createInstance();
    await engine.init({
      resources: groupCopyResources,
      lng: 'zh-CN',
      fallbackLng: false,
      interpolation: { escapeValue: false },
    });
    const gaps: string[] = [];
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
      await engine.changeLanguage(locale);
      for (const [key, definitions] of Object.entries(groupCopyDefinitions)) {
        const params = Object.fromEntries(
          Object.entries(definitions).map(([name, type]) => [name, type === 'number' ? 12003 : `raw-${name}<demo>`]),
        );
        const result = renderMessage(engine, { key, params } as Parameters<typeof renderMessage>[1], (key) =>
          gaps.push(key),
        );
        expect(result).not.toContain('{{');
        expect(result).not.toBe(key);
        for (const name of Object.keys(definitions))
          if ((definitions as Record<string, string>)[name] === 'string') expect(result).toContain(`raw-${name}<demo>`);
      }
      for (const n of [0, 1, 2, 12003]) {
        const expected = new Intl.NumberFormat(locale).format(n);
        for (const [key, countName] of Object.entries(groupCopyPluralParameters)) {
          const definition = (groupCopyDefinitions as Record<string, Record<string, string>>)[key]!;
          const params = Object.fromEntries(
            Object.entries(definition).map(([name, type]) => [
              name,
              name === countName ? n : type === 'number' ? 2 : `raw-${name}`,
            ]),
          );
          const result = renderMessage(engine, { key, params } as Parameters<typeof renderMessage>[1], (key) =>
            gaps.push(key),
          );
          expect(result).toContain(expected);
          if (locale === 'en' && key.endsWith('issueSessionsCell'))
            expect(result).toBe(`${expected} ${n === 1 ? 'session' : 'sessions'}`);
          if (locale === 'en' && key.endsWith('showMore'))
            expect(result).toBe(`Show ${expected} more ${n === 1 ? 'agent' : 'agents'}`);
          if (locale === 'en' && key.endsWith('confirmTitle'))
            expect(result).toBe(`Save ${expected} ${n === 1 ? 'change' : 'changes'}?`);
        }
      }
    }
    expect(gaps).toEqual([]);
  });
});

describe('isolated shared semantic/event four-language rendering', () => {
  it('renders every shared declaration and all n plural forms without fallback', async () => {
    const definitions = { ...semanticCopyDefinitions, ...eventDetailDefinitions };
    const resources = Object.fromEntries(
      Object.keys(semanticCopyResources).map((locale) => [
        locale,
        {
          translation: {
            ...semanticCopyResources[locale as keyof typeof semanticCopyResources].translation,
            ...eventDetailResources[locale as keyof typeof eventDetailResources].translation,
          },
        },
      ]),
    );
    const engine = i18next.createInstance();
    await engine.init({ resources, lng: 'zh-CN', fallbackLng: false, interpolation: { escapeValue: false } });
    const missing: string[] = [];
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
      await engine.changeLanguage(locale);
      for (const [key, definition] of Object.entries(definitions)) {
        for (const n of [0, 1, 2, 12000]) {
          const params = Object.fromEntries(
            Object.entries(definition).map(([name, type]) => [name, type === 'number' ? n : 'raw-' + name]),
          );
          const rendered = renderMessage(engine, { key: key as MessageKey, params } as MessageRef, (key) =>
            missing.push(key),
          );
          expect(rendered, `${locale}:${key}`).not.toBe(key);
          expect(rendered).not.toMatch(/{{|}}/);
          for (const [name, type] of Object.entries(definition)) {
            expect(rendered).toContain(
              type === 'number'
                ? key === 'semanticCopy.tokens'
                  ? n.toLocaleString(locale)
                  : String(n)
                : 'raw-' + name,
            );
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('problems native four-language rendering', () => {
  it('renders every declaration and both seconds plurals from its own resources without fallback', async () => {
    const { problemCopyDefinitions, problemCopyResources, problemCopyPluralParameters } =
      await import('../../src/shared/i18n/problem-copy');
    const engine = i18next.createInstance();
    await engine.init({
      resources: problemCopyResources,
      lng: 'zh-CN',
      fallbackLng: false,
      interpolation: { escapeValue: false },
    });
    const gaps: string[] = [];
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
      await engine.changeLanguage(locale);
      for (const [key, definitions] of Object.entries(problemCopyDefinitions)) {
        const params = Object.fromEntries(
          Object.entries(definitions).map(([name, type]) => [
            name,
            type === 'number' ? 12003 : 'raw-' + name + '<demo>',
          ]),
        );
        const result = renderMessage(engine, { key, params } as Parameters<typeof renderMessage>[1], (key) =>
          gaps.push(key),
        );
        expect(result).not.toContain('{{');
        expect(result).not.toBe(key);
        for (const [name, type] of Object.entries(definitions))
          if (type === 'string') expect(result).toContain('raw-' + name + '<demo>');
      }
      for (const seconds of [0, 1, 2, 12003]) {
        for (const key of Object.keys(problemCopyPluralParameters)) {
          const params = Object.fromEntries(
            Object.entries(problemCopyDefinitions[key as keyof typeof problemCopyDefinitions]).map(([name, type]) => [
              name,
              name === 'seconds' ? seconds : type === 'number' ? 2 : 'raw-' + name,
            ]),
          );
          const result = renderMessage(engine, { key, params } as Parameters<typeof renderMessage>[1], (key) =>
            gaps.push(key),
          );
          expect(result).toContain(String(seconds));
          if (locale === 'en') expect(result).toContain(seconds === 1 ? '1 second' : String(seconds) + ' seconds');
        }
      }
    }
    expect(gaps).toEqual([]);
  });
});

describe('Chronicle native four-language resources', () => {
  it('renders every independent declaration without fallback and preserves preformatted string parameters', async () => {
    const { chronicleChecksCopyDefinitions, chronicleChecksCopyResources } =
      await import('../../src/shared/i18n/chronicle-checks-copy');
    const { chronicleAuditorCopyDefinitions, chronicleAuditorCopyResources, chronicleAuditorPluralParameters } =
      await import('../../src/shared/i18n/chronicle-auditor-copy');
    for (const [definitions, resources] of [
      [chronicleChecksCopyDefinitions, chronicleChecksCopyResources],
      [chronicleAuditorCopyDefinitions, chronicleAuditorCopyResources],
    ] as const) {
      const engine = i18next.createInstance();
      await engine.init({ resources, lng: 'zh-CN', fallbackLng: false, interpolation: { escapeValue: false } });
      const gaps: string[] = [];
      for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
        await engine.changeLanguage(locale);
        for (const [key, parameters] of Object.entries(definitions)) {
          const params = Object.fromEntries(
            Object.entries(parameters as Record<string, 'string' | 'number'>).map(([name, type]) => [
              name,
              type === 'number' ? 12003 : `raw-${name}<原文>`,
            ]),
          );
          const rendered = renderMessage(engine, { key, params } as Parameters<typeof renderMessage>[1], (key) =>
            gaps.push(key),
          );
          expect(rendered).not.toBe(key);
          expect(rendered).not.toContain('{{');
          for (const [name, type] of Object.entries(parameters))
            if (type === 'string') expect(rendered).toContain(`raw-${name}<原文>`);
        }
        for (const [key, parameter] of Object.entries(chronicleAuditorPluralParameters)) {
          if (!(key in definitions)) continue;
          for (const n of [0, 1, 2, 12003]) {
            const parameters = definitions[key as keyof typeof definitions] as Record<string, string>;
            const params = Object.fromEntries(
              Object.entries(parameters).map(([name, type]) => [
                name,
                name === parameter ? n : type === 'number' ? 2 : `raw-${name}`,
              ]),
            );
            const rendered = renderMessage(engine, { key, params } as Parameters<typeof renderMessage>[1], (key) =>
              gaps.push(key),
            );
            expect(rendered).toContain(new Intl.NumberFormat(locale).format(n));
            expect(rendered).not.toContain('{{');
          }
        }
      }
      expect(gaps).toEqual([]);
    }
  });
});

describe('memory complete resource boundary', () => {
  it('renders all independent memory declarations in four languages without fallback', async () => {
    const { memoryCopyDefinitions, memoryCopyResources } = await import('../../src/shared/i18n/memory-settings-copy');
    const engine = i18next.createInstance();
    await engine.init({ resources: memoryCopyResources, lng: 'zh-CN', fallbackLng: false });
    const gaps: string[] = [];
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
      await engine.changeLanguage(locale);
      for (const [key, def] of Object.entries(memoryCopyDefinitions)) {
        const params = Object.fromEntries(
          Object.entries(def).map(([name, type]) => [name, type === 'number' ? 2 : 'raw-' + name]),
        );
        const value = renderMessage(engine, { key, params } as MessageRef, (key) => gaps.push(key));
        expect(value).not.toBe(key);
        expect(value).not.toContain('{{');
      }
    }
    expect(gaps).toEqual([]);
  });
  it('refreshes memoized typed and legacy consumers when language changes', async () => {
    const engine = await translator('zh-CN');
    function MemoProbe() {
      const m = useMessage();
      const legacy = useLegacyMessage();
      const typed = useMemo(() => m(message('memoryLibrary.title', {})), [m]);
      const old = useMemo(() => legacy(message('memoryLibrary.title', {}), 'fallback'), [legacy]);
      return createElement('output', null, typed + ' / ' + old);
    }
    render(createElement(I18nextProvider, { i18n: engine }, createElement(MemoProbe)));
    expect(screen.getByText('记忆 / 记忆')).toBeInTheDocument();
    await act(() => engine.changeLanguage('en'));
    expect(screen.getByText('Memory / Memory')).toBeInTheDocument();
  });
});

it('renders every independent shared-control and operation declaration in four locales with no fallback', async () => {
  const { commonControlsDefinitions } = await import('../../src/shared/i18n/messages');
  const { commonControlsResources, commonControlsPluralParameters } = await import('../../src/shared/i18n/resources');
  const { problemOperationDefinitions, problemOperationsResources } =
    await import('../../src/shared/i18n/problem-operations');
  const definitions = { ...commonControlsDefinitions, ...problemOperationDefinitions };
  const engine = i18next.createInstance();
  await engine.init({
    resources: Object.fromEntries(
      Object.entries(commonControlsResources).map(([locale, bundle]) => [
        locale,
        {
          translation: {
            ...bundle.translation,
            ...problemOperationsResources[locale as keyof typeof problemOperationsResources].translation,
          },
        },
      ]),
    ),
    lng: 'zh-CN',
    fallbackLng: false,
    supportedLngs: ['zh-CN', 'en', 'zh-HK', 'ja'],
    interpolation: { escapeValue: false },
  });
  const missing: string[] = [];
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
    await engine.changeLanguage(locale);
    for (const [key, declaration] of Object.entries(definitions)) {
      for (const n of [0, 1, 3, 12000]) {
        const params = Object.fromEntries(
          Object.entries(declaration).map(([name, type]) => [name, type === 'number' ? n : `原文-${name}-1,234.5`]),
        );
        const text = renderMessage(engine, { key, params } as MessageRef, (key) => missing.push(key));
        expect(text, locale + ': ' + key).not.toBe(key);
        expect(text).not.toMatch(/{{|}}/);
        for (const [name, type] of Object.entries(declaration))
          if (type === 'string') expect(text).toContain(params[name]);
      }
    }
    for (const [key, parameter] of Object.entries(commonControlsPluralParameters)) {
      const params = { [parameter]: 1 };
      if (key === 'detail.historyCollapsed') Object.assign(params, { from: 'raw-from', to: 'raw-to' });
      expect(renderMessage(engine, { key, params } as MessageRef, (key) => missing.push(key))).not.toBe(key);
    }
  }
  expect(missing).toEqual([]);
});
