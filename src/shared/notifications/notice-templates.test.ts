import { describe, expect, it } from 'vitest';
import { selectTelegramOutboundPath, telegramReadingText } from '../../core/channels/telegram.js';
import { renderConditionReminder } from '../../extensions/development/condition-reminders.js';
import { renderApprovalNotice } from '../../extensions/development/telegram-approvals.js';
import type { WorkItem } from '../../extensions/development/types.js';
import { ingestFailureNotice } from '../../extensions/chronicle/ingest-failure-notice.js';
import { composeDigestMessage } from '../../extensions/chronicle/clarification-surfacer.js';
import { buildCronFailureReceipt } from '../../core/scheduling/failure-notify.js';
import { renderWeatherChanges } from '../../extensions/weather-alerts/delivery.js';
import { renderReviewMessage } from '../../extensions/hermes/review-publish.js';
import { formatWordDaily } from '../../extensions/word-daily/format.js';
import { PERMISSION_DENIED_TEXT } from '../host-ops/command-gate.js';
import { noticeCopy } from './notice-copy.js';
import { noticeContent, renderPlainNotice, renderPlainNoticeEdit, type NoticeContent } from './plain-notice.js';
import { assertReadable } from './readability.js';

const PANEL = 'https://panel.example.test/runtime';
const condition = {
  id: 'c5',
  text: '在和助手的私聊里问一个长一点的问题，看回复过程和最后那条是否正常。',
  check: 'user',
  state: 'open',
} as const;

const approvalItem = {
  id: 'DEV-00000002',
  title: '升级容器的基础镜像',
  purpose: '修两个已知的安全问题',
  impact: '升级时所有容器要重建',
  description: '把基础镜像升到最新的补丁版本。',
  acceptance: [{ id: 'c1', text: '新镜像能启动', check: 'code', state: 'open' }],
  design: {
    size: 'small',
    scope: ['container/'],
    plan: 'p',
    brief: '要不要升级容器的基础镜像。能修两个已知的安全问题，升级时所有容器要重建，回复会慢大约 10 分钟。',
  },
  approval: { id: '00000000-0000-4000-8000-000000000000', status: 'pending' },
} as unknown as WorkItem;

const warning = {
  areaName: '广东省佛山市高明区',
  file: 'a',
  identifier: 'a',
  reference: 'a',
  headline: '高明区发布暴雨橙色预警',
  type: '暴雨',
  level: '橙色',
  issuedAt: '2026-11-05 09:00:00',
  expiresAt: null,
  content: '',
  detailAvailable: true,
  sourceUrl: 'https://www.weather.com.cn/alarm/a',
};
const failure = {
  agentGroupId: 'g',
  sessionId: 's',
  outboundMessageId: 'o',
  op: 'add-fragment-if-new',
  sourceMessageIds: ['-100:1'],
  attempts: 7,
  error: 'database is locked',
};
const finding = (text: string) =>
  ({
    kind: 'antipattern',
    attribution: 'infrastructure',
    patternKey: 'k',
    title: text,
    body: `三个会话里：${text}`,
    suggestion: `建议：${text}`,
    evidence: [{ threadId: 't1', at: '2026-10-15T00:00:00Z', label: text, quote: text }],
  }) as never;

const reader: Array<[string, NoticeContent, number]> = [
  [
    'condition reminder',
    renderConditionReminder({ ...condition, label: '私聊回复的实时预览' }, 'a'.repeat(16), PANEL),
    200,
  ],
  ['condition reminder without a title', renderConditionReminder(condition, 'a'.repeat(16)), 200],
  ['approval first screen', renderApprovalNotice({ item: approvalItem, page: 0 }) as NoticeContent, 400],
  ['approval later screen', renderApprovalNotice({ item: approvalItem, page: 1 }) as NoticeContent, 600],
  [
    'chronicle ingest failure',
    ingestFailureNotice({ ...failure, rawText: '下礼拜二下午去木工坊取定做的小书架，记得带上上次画好的尺寸图' }, PANEL),
    150,
  ],
  [
    'chronicle question',
    noticeContent(composeDigestMessage([{ id: 1, question: '「阿公」和「示例午」是同一个人吗？' }])),
    200,
  ],
  [
    'chronicle questions',
    noticeContent(
      composeDigestMessage([
        { id: 1, question: '「阿公」是同一个人吗？' },
        { id: 2, question: '这个地方对你重要吗？' },
      ]),
    ),
    200,
  ],
  [
    'scheduled task, repeating',
    buildCronFailureReceipt({ category: 'timeout', tries: 3, taskName: '每日天气早报', recurring: true }),
    120,
  ],
  [
    'scheduled task, once',
    buildCronFailureReceipt({ category: 'rate-limit', tries: 2, taskName: '提醒我交报告', recurring: false }),
    120,
  ],
  [
    'scheduled task, login',
    buildCronFailureReceipt({ category: 'auth', tries: 2, taskName: '日报', recurring: true }),
    120,
  ],
  [
    'review finding',
    noticeContent(
      renderReviewMessage(
        {
          ...(finding('已授权的合并仍被分类器拦截') as object),
          evidence: [
            { threadId: 't1', at: '2026-10-15T00:00:00Z', label: '代码助手《合并》', quote: '被自动审批拦着' },
          ],
        } as never,
        false,
        `${PANEL}/review-runs/20261105-020000`,
      ),
    ),
    400,
  ],
];
const markdown: Array<[string, string, number]> = [
  [
    'weather change',
    renderWeatherChanges([
      {
        areaName: warning.areaName,
        kind: 'issued',
        previous: null,
        detectedAt: '2026-11-05T01:00:00Z',
        current: warning,
      },
    ]),
    120,
  ],
  [
    'daily words',
    formatWordDaily(
      [
        {
          source: 'eudic',
          key: 'k',
          headword: 'resit',
          ipa: 'ˌriːˈsɪt',
          explanation: 'take an exam again',
          simpleRewrite: '',
          context: '',
          contextSource: '',
          example: 'He failed the resit.',
          exampleSource: 'Tatoeba',
        },
      ],
      { date: '2026-11-05' },
    )[0],
    400,
  ],
];
const plain: Array<[string, string, number]> = [
  [
    'condition: what is wrong',
    renderPlainNoticeEdit({ headline: noticeCopy.confirm.askHeadline, body: [noticeCopy.confirm.askBody] }).text,
    100,
  ],
  [
    'condition: feedback recorded',
    renderPlainNotice({ headline: noticeCopy.confirm.recordedHeadline, body: [noticeCopy.confirm.recordedBody] }).text,
    100,
  ],
  ['permission denied', PERMISSION_DENIED_TEXT, 60],
  ['runtime settings incomplete', noticeCopy.routeConfigError, 120],
];

describe('system notice templates', () => {
  it.each([...reader.map(([name, content, max]) => [name, content.text, max] as const), ...markdown, ...plain])(
    '%s reads as plain words',
    (_name, text, maxLength) => {
      assertReadable(text, { maxLength });
    },
  );

  it('keeps the headline in bold', () => {
    for (const [name, content] of reader) expect(content.reading_rich_html.startsWith('<b>'), name).toBe(true);
    for (const [name, text] of markdown) expect(text.startsWith('**'), name).toBe(true);
  });

  it('has no markup in the plain-text form of a reader notice', () => {
    for (const [name, content] of reader) {
      expect(content.text, name).not.toMatch(/\*\*|\\[()[\]*_`]|[\u0002\u0003]/);
    }
  });
});

const HOSTILE = '每日天气早报(深圳) [a] *x* _y_ `z` <i>&</i> http://evil.test/a';

function seenInHtml(html: string): string {
  return html
    .replace(/<br>/g, '\n')
    .replace(/<\/?b>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
function seenInMarkdownV2(v2: string): string {
  return v2.replace(/\\(.)|\*/g, (_all, escaped?: string) => escaped ?? '');
}

describe('outside text in the notices', () => {
  const hostile: Array<[string, NoticeContent]> = [
    [
      'condition reminder',
      renderConditionReminder({ ...condition, label: HOSTILE, text: HOSTILE }, 'a'.repeat(16), PANEL),
    ],
    ['chronicle ingest failure', ingestFailureNotice({ ...failure, rawText: HOSTILE }, PANEL)],
    ['scheduled task', buildCronFailureReceipt({ category: 'timeout', tries: 3, taskName: HOSTILE, recurring: true })],
    ['chronicle question', noticeContent(composeDigestMessage([{ id: 1, question: HOSTILE }]))],
    ['review finding', noticeContent(renderReviewMessage(finding(HOSTILE), true, null))],
  ];

  it.each(hostile)(
    '%s: bold stays and the words show as written on the rich path and both fallbacks',
    (_name, content) => {
      expect(content.reading_rich_html.startsWith('<b>')).toBe(true);
      expect(content.reading_rich_html).not.toMatch(/<a[ >]|<i>|\$/);
      expect(content.reading_rich_html).toContain('&lt;i&gt;&amp;&lt;/i&gt;');
      expect(seenInHtml(content.reading_rich_html)).toBe(content.text);
      expect(seenInMarkdownV2(content.reading_markdown_v2)).toBe(content.text);
      expect(content.reading_markdown_v2).toContain('\\(深圳\\) \\[a\\] \\*x\\* \\_y\\_ \\`z\\`');
      expect(content.reading_markdown_v2.startsWith('*')).toBe(true);
      expect(content.text).toContain('(深圳) [a] *x* _y_ `z`');
      expect(content.text).not.toMatch(/\*\*|\\|\$|[\u0002\u0003]/);
    },
  );
});

describe('delivery of the reader forms', () => {
  it('takes the direct send path that understands them, with or without buttons, and as an edit', () => {
    for (const buttons of [undefined, [[{ text: '好', callbackData: 'x:y' }]]]) {
      const content = renderPlainNotice({ headline: '标题', body: ['正文'], buttons });
      expect(selectTelegramOutboundPath({ kind: 'chat', content })).toBe('keyboard');
      expect(telegramReadingText(content as never)).toEqual({
        html: content.reading_rich_html,
        markdownV2: content.reading_markdown_v2,
        text: content.text,
      });
      const edit = { ...content, operation: 'edit', messageId: 'telegram:1:2' };
      expect(telegramReadingText(edit as never)).not.toBeNull();
    }
  });
});
