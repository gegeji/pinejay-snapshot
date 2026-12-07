import BetterSqlite3 from 'better-sqlite3';
import { beforeAll, describe, expect, test, vi } from 'vitest';

import { buildSampleTrail } from './__fixtures__/review-trail-sample.js';
import { buildRenderPage, modelDisplayName, reviewTrailSummary, type ReviewRecordInput } from './render-page.js';
import { buildReviewTrail, type ReviewTrail } from './review-trail.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

const EMPTY_TRAIL: ReviewTrail = {
  steps: [],
  items: [],
  feedbackRecorded: false,
  summary: {
    reviews: 0,
    revisions: 0,
    items: 0,
    implemented: 0,
    reasonAccepted: 0,
    declinedAtPublication: 0,
    notImplemented: 0,
    reasonRejected: 0,
    open: 0,
    lastVerdict: null,
    lastVersion: null,
    publishedVersion: null,
  },
};

const CURRENT = {
  htmlRevision: 3,
  stateVersion: 2,
  designJustification: '标题与正文形成清晰层级。',
  informationJustification: 'A=3 与 B=5 均和源数据一致。',
  aestheticsJustification: '间距、对比度与标签可读性良好。<script>',
  kindJustification: '截图内容与声明的 infographic 类型一致。',
  styleJustification: '画面没有重复概念卡片或 Alma 连接带。',
};

let TRAIL: ReviewTrail;
beforeAll(() => {
  const db = new BetterSqlite3(migratedCentralDbImage());
  vi.useFakeTimers({ toFake: ['Date'] });
  let now = Date.UTC(2026, 9, 29, 5, 47);
  vi.setSystemTime(now);
  try {
    TRAIL = buildReviewTrail(
      db,
      buildSampleTrail(db, (ms) => vi.setSystemTime((now += ms))),
    );
  } finally {
    vi.useRealTimers();
  }
});

const LEGACY_TRAIL: ReviewTrail = {
  ...EMPTY_TRAIL,
  summary: { ...EMPTY_TRAIL.summary, reviews: 1, lastVerdict: 'pass', lastVersion: 1 },
  steps: [
    {
      type: 'submit',
      version: 1,
      at: Date.UTC(2026, 9, 27, 6, 0),
      captures: [{ id: 'screenshot_old', label: null, redrawable: false }],
    },
    {
      type: 'review',
      number: 1,
      version: 1,
      htmlRevision: 5,
      stateVersion: 0,
      status: 'pass',
      at: Date.UTC(2026, 9, 27, 6, 1),
      feedbackRecorded: false,
      checks: [],
      raised: [],
      legacy: { revisionInstructions: null, advice: '把虚线加强，用红色标出错误路径。' },
      reviewerModel: null,
      authorModel: null,
    },
  ],
};

function page(record: Partial<ReviewRecordInput> = {}) {
  return buildRenderPage(
    {
      id: 'widget_reviewed',
      title: 'Reviewed artifact',
      html: '<p>complete</p>',
      isStreaming: false,
      theme: 'light',
      reviewRecord: { style: null, designCase: null, trail: EMPTY_TRAIL, current: CURRENT, ...record },
    },
    'standard',
  );
}

function record(html: string): string {
  const start = html.indexOf('<div class="widget-record">');
  const end = html.indexOf('<script>', start);
  return html.slice(start, end);
}

function steps(html: string): string[] {
  return record(html).split('<li class="wr-step"').slice(1);
}

describe('published widget review record', () => {
  test('three sections follow the widget frame in order, each naming its source', () => {
    const html = page({ trail: TRAIL });
    const frame = html.indexOf('id="widget-frame"');
    const basis = html.indexOf('data-record="basis"');
    const trail = html.indexOf('data-record="trail"');
    const current = html.indexOf('data-record="current"');
    expect(frame).toBeGreaterThan(0);
    expect(basis).toBeGreaterThan(frame);
    expect(trail).toBeGreaterThan(basis);
    expect(current).toBeGreaterThan(trail);
    expect(html).toContain('制作依据');
    expect(html).toContain('这件作品创建时没有抽选风格。');
    expect(html).toContain('评审过程');
    expect(html).toContain(
      '作者每次修订时，同时提交新版本和对每条意见的回应。下一次评审先复核这些回应，再提出新意见。',
    );
    expect(html).toContain('当前版本评审');
    expect(html).toContain('对应当前版本和状态第 2 版的评审结论。');
  });

  test('the three sections share one width and inset areas never sink below the card', () => {
    const html = page({ trail: TRAIL });
    const rule = (selector: string) => html.match(new RegExp(`\\n\\s*${selector} \\{[^}]*\\}`))?.[0] ?? '';
    expect(rule('\\.widget-record')).toContain('max-width: 1472px;');
    expect(rule('\\.wr-card-trail')).not.toMatch(/width|align-self/);
    for (const selector of ['\\.wr-index-list', '\\.wr-row-raised']) {
      expect(rule(selector)).toContain('background: var(--wr-inset);');
    }
    expect(html).toContain('--wr-inset: color-mix(in srgb, var(--panel-text) 4%, transparent);');
    expect(html).toContain('--wr-neutral-bg: var(--panel-tag-bg);');
  });

  test('the header sums up reviews, revisions, the outcome and where every item ended', () => {
    expect(reviewTrailSummary(TRAIL)).toBe(
      '4 次评审，3 次修订，最后在第 4 版通过并发布。9 条意见中 8 条已落实，1 条建议在发布时没有采纳。',
    );
    expect(page({ trail: TRAIL })).toContain('<p class="wr-summary">4 次评审，3 次修订，最后在第 4 版通过并发布。');
    expect(reviewTrailSummary(EMPTY_TRAIL)).toBe('没有评审记录。');
  });

  test('the timeline runs submit, review, revision and publication in order, with consecutive versions', () => {
    const html = page({ trail: TRAIL });
    const list = steps(html);
    expect(list.map((step) => step.match(/data-step="(\w+)"/)![1])).toEqual([
      'submit',
      'review',
      'revision',
      'review',
      'revision',
      'review',
      'revision',
      'review',
      'publication',
    ]);
    expect(list[0]).toContain('<h3>提交</h3>');
    expect(list[0]).toContain('作者完成第 1 版，请求评审。');
    expect(list[1]).toContain('<h3>第 1 次评审</h3>');
    expect(list[1]).toContain('data-tone="bad">需修改</span>');
    expect(list[1]).toContain('评审第 1 版，提出 5 条意见');
    expect(list[2]).toContain('<h3>修订</h3>');
    expect(list[2]).toContain('作者提交第 2 版，同时回应 5 条意见');
    expect(list[3]).toContain('评审第 2 版。复核 5 条，4 条已落实，F2 未落实；另提 2 条新意见');
    expect(list[4]).toContain('作者提交第 3 版，同时回应 3 条意见');
    expect(list[5]).toContain('评审第 3 版。复核 3 条，全部落实；另提 1 条新意见');
    expect(list[6]).toContain('作者提交第 4 版，同时回应 1 条意见');
    expect(list[7]).toContain('data-tone="ok">通过</span>');
    expect(list[7]).toContain('评审第 4 版。复核 1 条，已落实；另提 1 条建议');
    expect(list[8]).toContain('<h3>发布</h3>');
    expect(list[8]).toContain('作者发布第 4 版，没有采纳 1 条建议');
    const trail = record(html).slice(
      record(html).indexOf('data-record="trail"'),
      record(html).indexOf('data-record="current"'),
    );
    expect(trail).not.toMatch(/第 (7|10) 版|HTML 第|修订为第|第 \d+ 轮/);
  });

  test('a review checks the answers before raising new items, and a failed blocking check says so', () => {
    const list = steps(page({ trail: TRAIL }));
    const second = list[3]!;
    expect(second.indexOf('复核上次的回应')).toBeLessThan(second.indexOf('新意见</h4>'));
    const f2 = second.slice(second.indexOf('data-item="F2"'), second.indexOf('data-item="F3"'));
    expect(f2).toContain('data-reopened="true"');
    expect(f2).toContain('data-tone="bad">未落实</span>');
    expect(f2).toContain('The international channel has arrows but no event nodes.');
    expect(f2).toContain('阻断意见，作者需要再修订一次');
    expect(second.match(/阻断意见，作者需要再修订一次/g)).toHaveLength(1);
    expect(second).toContain('<span class="wr-row-dim">风格合规</span>');
    expect(second).toContain('Draw a node at each event on both wedges, with arrows between them.');
    const third = list[5]!;
    expect(third.slice(third.indexOf('data-item="F2"'))).toContain('data-tone="ok">已落实</span>');
    expect(third).not.toContain('data-reopened');
    expect(list[1]).not.toContain('复核上次的回应');
  });

  test('answers sit in the revision that carried them, and declines at publication in the publication', () => {
    const list = steps(page({ trail: TRAIL }));
    const labels = (step: string) => [...step.matchAll(/data-item="(F\d+)"/g)].map((match) => match[1]);
    expect(labels(list[2]!)).toEqual(['F1', 'F2', 'F3', 'F4', 'F5']);
    expect(labels(list[4]!)).toEqual(['F2', 'F6', 'F7']);
    expect(labels(list[6]!)).toEqual(['F8']);
    expect(list[2]).toContain('data-tone="adopt">采纳</span>');
    expect(list[4]).toContain('两条通道各有三个事件节点。');
    expect(labels(list[8]!)).toEqual(['F9']);
    expect(list[8]).toContain('data-tone="warn">不采纳</span>');
    expect(list[8]).toContain('上海停战属于另一套机制，单独列出更清楚。');
    expect(list[8]).toContain('建议不影响发布。发布后没有再评审，这条理由没有经过复核。');
  });

  test('the by-item table gives each final status and the review that settled it', () => {
    const html = page({ trail: TRAIL });
    const index = record(html).slice(record(html).indexOf('<aside class="wr-index"'), record(html).indexOf('</aside>'));
    expect(index).toContain('按意见查看');
    expect(index.match(/<button type="button" class="wr-index-row"/g)).toHaveLength(9);
    const row = (label: string) => index.slice(index.indexOf(`data-item="${label}"`)).split('</button>')[0]!;
    expect(row('F1')).toContain('data-tone="ok">已落实</span>');
    expect(row('F1')).toContain('第 2 次评审确认');
    expect(row('F2')).toContain('改了两次。第 2 次评审判未落实，第 3 次评审确认');
    expect(row('F6')).toContain('第 3 次评审确认');
    expect(row('F8')).toContain('第 4 次评审确认');
    expect(row('F9')).toContain('data-tone="warn">未采纳</span>');
    expect(row('F9')).toContain('发布时说明理由，没有复核');
    expect(html).toContain("rows[a].setAttribute('data-highlight', 'true')");
    expect(record(html).indexOf('<aside class="wr-index"')).toBeLessThan(record(html).indexOf('<ol class="wr-steps">'));
  });

  test('version images sit in the submit and revision steps, redrawn from snapshots', () => {
    const html = page({ trail: TRAIL });
    const list = steps(html);
    const framed = list.map((step) => (step.includes('wr-thumb-frame') ? step.match(/data-step="(\w+)"/)![1] : null));
    expect(framed).toEqual(['submit', null, 'revision', null, 'revision', null, 'revision', null, null]);
    expect(list[0]).toMatch(/data-src="\/widget\/widget_reviewed\?mode=snapshot&amp;capture=screenshot_[0-9a-f]+"/);
    expect(list[0]).toContain('aria-label="第 1 版"');
    expect(html).not.toMatch(/<img\b/);
    const legacy = page({ trail: LEGACY_TRAIL });
    expect(legacy).not.toContain('capture=screenshot_old');
    expect(legacy).toContain('这一版 HTML 没有保存，无法重绘。');
  });

  test('a review recorded without itemized feedback shows its whole-text advice', () => {
    const html = page({ trail: LEGACY_TRAIL });
    expect(reviewTrailSummary(LEGACY_TRAIL)).toBe('1 次评审，最后在第 1 版通过。');
    const review = steps(html)[1]!;
    expect(review).toContain('评审第 1 版');
    expect(review).toContain('这件作品评审时还没有记录逐条意见和作者回应。下面是当时评审给出的整段意见。');
    expect(review).toContain('把虚线加强，用红色标出错误路径。');
    expect(html).not.toContain('<aside class="wr-index"');
  });

  test('the current section keeps the verdicts and design layer, with a five-verdict badge for old reviews', () => {
    const five = page();
    expect(five).toContain('五项全部通过');
    expect(five).toContain('<svg class="wr-check"');
    expect(five).not.toContain('widget-review-design-layer');
    const six = page({
      current: {
        ...CURRENT,
        copyJustification: '图注直接陈述结论，页脚只写数据来源。',
        designLayer: {
          followsDirection: { answer: true, justification: '粗墨线横穿全图，执行了方向。' },
          resemblesRecent: { answer: true, justification: '与上一张图的版式相同。<b>' },
          advice: '',
        },
      },
    });
    expect(six).toContain('六项全部通过');
    expect(six).toContain('只作建议，不影响能否发布。');
    expect(six).toContain('图注直接陈述结论，页脚只写数据来源。');
    expect(six).toContain(
      '<span class="wr-layer-a">是</span><span class="wr-layer-r">粗墨线横穿全图，执行了方向。</span>',
    );
    expect(six).toContain(
      '<span class="wr-layer-a">雷同</span><span class="wr-layer-r">与上一张图的版式相同。&lt;b&gt;</span>',
    );
    expect(six).not.toContain('>设计建议<');
    expect(six).toContain('执行抽中的风格和设计案');
    expect(six).toContain('与近期作品雷同');
    expect(six).not.toContain('像默认样式');
    expect(six).toContain('间距、对比度与标签可读性良好。&lt;script&gt;');

    expect(page({ current: undefined })).toContain('这里没有与当前状态对应的评审');
  });

  test('the current section names the review and the consecutive version, with page state only when there is one', () => {
    const current = (html: string) => html.slice(html.indexOf('data-record="current"'));
    const latest = current(page({ trail: TRAIL, current: { ...CURRENT, htmlRevision: 10, stateVersion: 0 } }));
    expect(latest).toContain('第 4 次评审的结论，对应第 4 版。');
    expect(latest).not.toMatch(/HTML 第|第 10 版|状态第|轮/);
    const stateful: ReviewTrail = {
      ...LEGACY_TRAIL,
      steps: LEGACY_TRAIL.steps.map((step) => (step.type === 'review' ? { ...step, stateVersion: 3 } : step)),
    };
    expect(current(page({ trail: stateful, current: { ...CURRENT, htmlRevision: 5, stateVersion: 3 } }))).toContain(
      '第 1 次评审的结论，对应第 1 版和状态第 3 版。',
    );
    expect(current(page({ trail: TRAIL, current: undefined }))).toContain(
      '页面状态在发布后改变过，这里没有与当前状态对应的评审；发布时的结论见评审过程的第 4 次评审。',
    );
    const whole = record(page({ trail: TRAIL, current: { ...CURRENT, htmlRevision: 10, stateVersion: 0 } }));
    expect(whole).not.toMatch(/轮|HTML 第/);
  });

  test('an aesthetics revise in a passing review reads as advice, not as a pass', () => {
    const html = page({ current: { ...CURRENT, copyJustification: '文案通过。', aestheticsStatus: 'revise' } });
    const current = html.slice(html.indexOf('data-record="current"'));
    expect(current).toContain('五项通过，一项为建议修改');
    expect(current).not.toContain('六项全部通过');
    expect(current).toContain('data-tone="warn">需修改，只作建议</span>');
    expect(current.match(/<svg class="wr-check"/g)).toHaveLength(5);
    const passing = page({ current: { ...CURRENT, copyJustification: '文案通过。', aestheticsStatus: 'pass' } });
    expect(passing).toContain('六项全部通过');
    expect(passing).not.toContain('需修改，只作建议');
  });

  test('the record uses words and spacing, not separator or check glyphs', () => {
    const text = record(page({ trail: TRAIL, current: { ...CURRENT, copyJustification: '文案通过。' } }));
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/[·•→✓✔]/);
    expect(text).not.toMatch(/\s·\s/);
  });

  test('screenshot-only modes carry no record', () => {
    const input = {
      id: 'widget_reviewed',
      title: 'Reviewed artifact',
      html: '<p>complete</p>',
      isStreaming: false,
      theme: 'light' as const,
      reviewRecord: { style: null, designCase: null, trail: TRAIL, current: CURRENT },
    };
    for (const mode of ['rasterize', 'review', 'snapshot'] as const) {
      expect(buildRenderPage(input, mode)).not.toContain('widget-record');
    }
  });

  test('a snapshot page reads the capture and reports its height to the record page', () => {
    const html = buildRenderPage(
      {
        id: 'widget_reviewed',
        title: null,
        html: '<p>old</p>',
        isStreaming: false,
        theme: 'light',
        captureId: 'screenshot_main',
      },
      'snapshot',
    );
    expect(html).toContain('/api/widgets/widget_reviewed/html?capture=screenshot_main');
    expect(html).toContain('/api/widgets/widget_reviewed/state?capture=screenshot_main');
    expect(html).toContain('widget-snapshot-size');
    expect(html).toMatch(/<iframe[^>]*sandbox="allow-scripts"/);
  });

  test('a review page for a declared view reads that state snapshot with the current HTML', () => {
    const sha = 'a'.repeat(64);
    const html = buildRenderPage(
      {
        id: 'widget_reviewed',
        title: null,
        html: '<p>draft</p>',
        isStreaming: true,
        theme: 'light',
        stateSnapshot: sha,
      },
      'review',
    );
    expect(html).toContain('"/api/widgets/widget_reviewed/html"');
    expect(html).toContain(`/api/widgets/widget_reviewed/state?stateSnapshot=${sha}`);
  });
});

describe('who reviewed', () => {
  test.each([
    ['gpt-6.1-sol', 'GPT'],
    ['auto/gpt-6.1-sol', 'GPT'],
    ['claude-opus-5-5', 'Opus'],
    ['claude-sonnet-4-6', 'Sonnet'],
    ['some-other-model', 'some-other-model'],
  ])('%s reads as %s', (model, name) => {
    expect(modelDisplayName(model)).toBe(name);
  });

  test('a review row names its reviewer and the author; an older review names neither', () => {
    const reviewed = LEGACY_TRAIL.steps.map((step) =>
      step.type === 'review' ? { ...step, reviewerModel: 'gpt-6.1-sol', authorModel: 'claude-opus-5-5' } : step,
    );
    const html = record(page({ trail: { ...LEGACY_TRAIL, steps: reviewed } }));
    expect(html).toContain('<p class="wr-step-by">由 GPT 评审，作者是 Opus</p>');
    expect(record(page({ trail: LEGACY_TRAIL }))).not.toContain('wr-step-by');
  });
});
