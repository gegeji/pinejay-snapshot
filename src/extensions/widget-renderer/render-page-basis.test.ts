import BetterSqlite3 from 'better-sqlite3';
import { beforeAll, describe, expect, test, vi } from 'vitest';

import { buildSampleTrail } from './__fixtures__/review-trail-sample.js';
import type { RuledDesignCase, StyleCheckRun, WidgetStyle } from './db.js';
import { buildRenderPage, type CurrentVisualReview, type ReviewRecordInput } from './render-page.js';
import { buildReviewTrail, type ReviewTrail, type ReviewTrailStep } from './review-trail.js';
import { STYLE_CHECK_KEYS, STYLE_CHECK_LABELS, type StyleCheckResult } from './style-sets/checks.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

const DRAW_ID = `style_${'a'.repeat(32)}`;
const STYLE: WidgetStyle = {
  styleSetId: 'journal',
  variantId: 'two-stacked',
  category: 'function-relation',
  drawId: DRAW_ID,
};
const SAMPLE_URL = '/widget/style-sets/journal?variant=two-stacked';
const SKETCH_URL = `/widget/style-sketches/${DRAW_ID}`;

const RULED: RuledDesignCase = {
  designCase: {
    conclusion: '价格上限压在均衡价以下时，差额就是短缺。',
    boldMove: {
      plain: false,
      what: '短缺画成两线之间的一段',
      where: 'b 面板上限价那条线上',
      why: '结论成为一段距离',
      risk: '',
    },
    requests: [
      { type: 'deviate', detail: '在图上方加标题，碰到成立条件第 2 条。' },
      { type: 'illustrative', detail: '需求曲线用估算的数字。' },
    ],
    sketchHtml: '<div style="width:400px;height:200px;border:1px solid #A1A1AA"></div>',
    sketchNote: '框内是大胆的一笔。',
  },
  rulings: {
    conclusion: { approved: true, reply: '结论是一句判断，图能画出来。' },
    boldMove: { approved: true, reply: '短缺画成一段，唯一上色。' },
    requests: [
      { approved: false, reply: '不加图上标题，结论移到图注第一句。' },
      { approved: true, reply: '图注写明数字是示意。' },
    ],
  },
  ruledBy: { route: 'codex-oauth', model: 'gpt-6.1-sol' },
  submittedAt: Date.UTC(2026, 9, 29, 5, 40),
  ruledAt: Date.UTC(2026, 9, 29, 5, 44),
};

const CURRENT: CurrentVisualReview = {
  htmlRevision: 10,
  stateVersion: 0,
  designJustification: '标题与正文形成清晰层级。',
  informationJustification: 'A=3 与 B=5 均和源数据一致。',
  aestheticsJustification: '间距、对比度与标签可读性良好。',
  kindJustification: '截图内容与声明的 infographic 类型一致。',
  styleJustification: '五条成立条件都在画面里。',
  copyJustification: '图注直接陈述结论。',
  designLayer: {
    followsDirection: { answer: true, justification: '两个面板上下排，短缺一段是全图唯一的橙色。' },
    resemblesRecent: { answer: false, justification: '近期作品都是单栏柱图。<b>' },
    advice: '',
  },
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

function results(failed: Partial<Record<(typeof STYLE_CHECK_KEYS)[number], string>> = {}): StyleCheckResult[] {
  return STYLE_CHECK_KEYS.map((key) => ({
    key,
    passed: !(key in failed),
    detail: failed[key] ?? `${STYLE_CHECK_LABELS[key]}合规的说明。`,
  }));
}

function run(at: number, htmlRevision: number, failed: Parameters<typeof results>[0] = {}): StyleCheckRun {
  const list = results(failed);
  return {
    id: `stylecheck_${at}`,
    widgetId: 'widget_style',
    htmlRevision,
    passed: list.every((result) => result.passed),
    results: list,
    createdAt: at,
  };
}

function reviews(): Extract<ReviewTrailStep, { type: 'review' }>[] {
  return TRAIL.steps.filter((step): step is Extract<ReviewTrailStep, { type: 'review' }> => step.type === 'review');
}

function checkRuns(): StyleCheckRun[] {
  const [first, ...rest] = reviews();
  return [
    run(first!.at - 3000, 1, { typeSize: '有 12px 的字，低于下限 16px。' }),
    run(first!.at - 2000, 1, { colorValues: '#0072B3 不在 04 期刊图版 的色值表里。', icons: '用了外部资源。' }),
    run(first!.at, 1),
    ...rest.map((review) => run(review.at, review.htmlRevision)),
  ];
}

function page(record: Partial<ReviewRecordInput> = {}): string {
  return buildRenderPage(
    {
      id: 'widget_style',
      title: 'Styled',
      html: '<p>complete</p>',
      isStreaming: false,
      theme: 'light',
      reviewRecord: {
        style: STYLE,
        designCase: RULED,
        kind: 'infographic',
        sampleUrl: SAMPLE_URL,
        sketchUrl: SKETCH_URL,
        styleChecks: checkRuns(),
        trail: TRAIL,
        current: CURRENT,
        ...record,
      },
    },
    'standard',
  );
}

function section(html: string, name: 'basis' | 'trail' | 'current'): string {
  const start = html.indexOf(`data-record="${name}"`);
  const next = { basis: 'data-record="trail"', trail: 'data-record="current"', current: '<script>' }[name];
  return html.slice(start, html.indexOf(next, start));
}

function steps(html: string): string[] {
  return section(html, 'trail').split('<li class="wr-step"').slice(1);
}

const field = (label: string) => `<span class="wr-field-label">${label}</span>`;

describe('制作依据 of a style-set widget', () => {
  test('names the kind, the set with its spec link, the drawn variant and why this set', () => {
    const basis = section(page(), 'basis');
    expect(basis).toContain(field('风格'));
    expect(basis).toContain('<span class="wr-style-name">信息图，04 期刊图版</span>');
    expect(basis).toContain(`href="${SAMPLE_URL}"`);
    expect(basis).toContain('>规格和样张</a>');
    expect(basis).toContain('可变项取两个面板上下排。内容类别是函数关系，这一类只有 04 适用。');
    const drawnFromThree = section(
      page({ style: { styleSetId: 'ft', variantId: 'pink', category: 'quantity-comparison', drawId: DRAW_ID } }),
      'basis',
    );
    expect(drawnFromThree).toContain('内容类别是数量对照，从适用的 3 套里抽中。');
  });

  test('shows the conclusion, the bold move with its ruling, and each other request with its ruling', () => {
    const basis = section(page(), 'basis');
    const conclusion = basis.slice(basis.indexOf(field('结论')), basis.indexOf(field('大胆的一笔')));
    expect(conclusion).toContain('价格上限压在均衡价以下时，差额就是短缺。');
    expect(conclusion).not.toContain('wr-ruling');
    const bold = basis.slice(basis.indexOf(field('大胆的一笔')), basis.indexOf(field('其他申请')));
    expect(bold).toContain('短缺画成两线之间的一段，b 面板上限价那条线上');
    expect(bold).toContain('data-tone="ok">批准</span><span class="wr-ruling-reply">短缺画成一段，唯一上色。</span>');
    const requests = basis.slice(basis.indexOf(field('其他申请')), basis.indexOf(field('草图')));
    expect(requests).toContain('<strong>偏离规格：</strong>在图上方加标题，碰到成立条件第 2 条。');
    expect(requests).toContain(
      'data-tone="bad">驳回</span><span class="wr-ruling-reply">不加图上标题，结论移到图注第一句。</span>',
    );
    expect(requests).toContain('<strong>示意数据：</strong>需求曲线用估算的数字。');
    expect(requests.indexOf('偏离规格')).toBeLessThan(requests.indexOf('示意数据'));
  });

  test('a rejected conclusion shows its ruling, a plain bold move says so, and no requests means no row', () => {
    const basis = section(
      page({
        designCase: {
          ...RULED,
          designCase: {
            ...RULED.designCase,
            boldMove: { plain: true, what: '本色', where: '', why: '面板本身就把结论画出来了。', risk: '' },
            requests: [],
          },
          rulings: {
            conclusion: { approved: false, reply: '结论改成一句判断：上限越低短缺越大。' },
            boldMove: { approved: true, reply: '本色就够。' },
            requests: [],
          },
        },
      }),
      'basis',
    );
    expect(basis).toContain(
      'data-tone="bad">驳回</span><span class="wr-ruling-reply">结论改成一句判断：上限越低短缺越大。</span>',
    );
    expect(basis).toContain('本色：面板本身就把结论画出来了。');
    expect(basis).not.toContain(field('其他申请'));
  });

  test('shows the sketch as a thumbnail with its note', () => {
    const basis = section(page(), 'basis');
    const sketch = basis.slice(basis.indexOf(field('草图')));
    expect(sketch).toContain(`href="${SKETCH_URL}"`);
    expect(sketch).toContain(`data-src="${SKETCH_URL}?mode=snapshot"`);
    expect(sketch).toContain('aria-label="设计案草图"');
    expect(sketch).toContain('框内是大胆的一笔。');
  });

  test('author text is escaped', () => {
    const basis = section(
      page({
        designCase: {
          ...RULED,
          designCase: { ...RULED.designCase, conclusion: '<script>x</script>', sketchNote: '<b>y</b>' },
        },
      }),
      'basis',
    );
    expect(basis).not.toContain('<script>x');
    expect(basis).toContain('&lt;script&gt;x');
    expect(basis).toContain('&lt;b&gt;y');
  });

  test('a widget made without a style set says only that', () => {
    for (const record of [
      { style: null, designCase: null },
      { style: STYLE, designCase: null },
    ]) {
      const basis = section(page(record), 'basis');
      expect(basis).toContain('这件作品创建时没有抽选风格。');
      expect(basis).not.toContain(field('风格'));
    }
  });
});

describe('评审过程 of a style-set widget', () => {
  test('the header counts the design case, reviews and items, with chips for implemented items and returns', () => {
    const trail = section(page(), 'trail');
    expect(trail).toContain('<p class="wr-summary">设计案 1 版，成稿评审 4 次，9 条意见</p>');
    expect(trail).toContain(`data-tone="ok">${TRAIL.summary.implemented} 条已落实</span>`);
    expect(trail).toContain('data-tone="warn">Host 校验退回 2 次</span>');
    expect(section(page({ styleChecks: [] }), 'trail')).not.toContain('Host 校验退回');
  });

  test('the draw, the design case and its ruling come before the first submission', () => {
    const list = steps(page());
    expect(list.slice(0, 4).map((step) => step.match(/data-step="(\w+)"/)![1])).toEqual([
      'draw',
      'case',
      'ruling',
      'submit',
    ]);
    expect(list[0]).toContain('<h3>抽风格</h3>');
    expect(list[0]).toContain('Host 抽中 04 期刊图版，可变项取两个面板上下排。');
    expect(list[1]).toContain('<h3>交设计案</h3>');
    expect(list[1]).toContain('作者交设计案：结论、大胆的一笔、2 项申请和草图。');
    expect(list[2]).toContain('<h3>批设计案</h3>');
    expect(list[2]).toContain('批复 4 项：3 项批准，1 项驳回。驳回的那项照批复改，不用重交设计案。');
    expect(list[2]).toContain('<span class="wr-check-label">偏离规格</span>');
    expect(list[2]).toContain('不加图上标题，结论移到图注第一句。');
    expect(list[2]).not.toContain('<span class="wr-check-label">结论</span>');
  });

  test('a version the Host checks sent back lists each failed item, then the pass that led to review', () => {
    const submit = steps(page())[3]!;
    expect(submit).toContain('data-tone="returned"');
    expect(submit).toContain('<h3>提交第 1 版</h3>');
    expect(submit).toContain('data-tone="warn">Host 校验未过</span>');
    expect(submit).toContain('作者完成第 1 版，Host 校验发现 1 处不合规格而退回。');
    expect(submit).toContain(
      '<span class="wr-check-label">字号行高</span><span class="wr-check-detail">有 12px 的字，低于下限 16px。</span>',
    );
    expect(submit).toContain('再交，Host 校验发现 2 处不合规格而退回。');
    expect(submit).toContain('<span class="wr-check-label">色值</span>');
    expect(submit).toContain('<span class="wr-check-label">图标来源</span>');
    expect(submit).toContain('作者修正后再交，校验通过，进入第 1 次评审。');
    expect(submit).toContain('第 1 版缩略图（点击放大）');
    expect(submit.indexOf('字号行高')).toBeLessThan(submit.indexOf('再交'));
  });

  test('a revision that passed the Host checks at once says so in its lane', () => {
    const revision = steps(page()).find((step) => step.includes('data-step="revision"'))!;
    expect(revision).toContain('<h3>修订为第 2 版</h3>');
    expect(revision).toContain('<span>Host 校验通过</span>');
    expect(revision).not.toContain('，Host 校验通过');
    expect(revision).not.toContain('Host 校验未过');
    expect(revision).not.toContain('wr-check-fail');
  });
});

describe('当前版本评审 of a style-set widget', () => {
  test('lists the eight Host checks of the reviewed version, in order, with their measurements', () => {
    const current = section(page(), 'current');
    expect(current).toContain('data-tone="ok">阻断类全部通过</span>');
    const checks = current.slice(current.indexOf('<h3 class="wr-sub">Host 校验</h3>'), current.indexOf('评审意见类别'));
    const names = [...checks.matchAll(/<span class="wr-verdict-name">([^<]+)<\/span>/g)].map((match) => match[1]);
    expect(names).toEqual(STYLE_CHECK_KEYS.map((key) => STYLE_CHECK_LABELS[key]));
    expect(checks).toContain('色板合规的说明。');
    const stale = section(page({ styleChecks: checkRuns().slice(0, 3) }), 'current');
    expect(stale).not.toContain('Host 校验</h3>');
  });

  test('the blocking categories carry the reviewer verdicts and the advice categories the item outcomes', () => {
    const current = section(page(), 'current');
    const blocking = current.slice(current.indexOf('阻断类</p>'), current.indexOf('建议类'));
    const names = [...blocking.matchAll(/<span class="wr-verdict-name">([^<]+)<\/span>/g)].map((match) => match[1]);
    expect(names).toEqual(['设计层级', '信息准确性', '类型一致性', '风格合规', '文案']);
    expect(blocking).toContain('五条成立条件都在画面里。');
    const advice = current.slice(current.indexOf('建议类'));
    expect(advice).toContain('只作建议，不影响能否发布');
    const row = (name: string) =>
      advice.slice(advice.indexOf(`<span class="wr-verdict-name">${name}</span>`)).split('</div>')[0]!;
    expect(row('审美')).toContain('data-tone="warn">未采纳</span>');
    expect(row('审美')).toContain('第 4 次评审的 F9');
    expect(row('设计')).toContain('data-tone="adopt">已采纳</span>');
    expect(advice).toContain('<strong>执行抽中的风格和设计案：</strong>是。两个面板上下排，短缺一段是全图唯一的橙色。');
    expect(advice).toContain('<strong>与近期作品雷同：</strong>不雷同。近期作品都是单栏柱图。&lt;b&gt;');
  });

  test('an advice category with no items reads as no advice', () => {
    const empty: ReviewTrail = { ...TRAIL, items: [] };
    const advice = section(page({ trail: empty }), 'current');
    expect(advice.match(/data-tone="neutral">无意见<\/span>/g)).toHaveLength(2);
  });

  test('without a review of the current state the section says so', () => {
    expect(section(page({ current: undefined }), 'current')).toContain('这里没有与当前状态对应的评审');
  });

  test('the record uses words and spacing, not separator or check glyphs', () => {
    const html = page();
    const record = html.slice(
      html.indexOf('<div class="widget-record">'),
      html.indexOf('<script>', html.indexOf('<div class="widget-record">')),
    );
    expect(record).not.toMatch(/[·•→✓✔]/);
  });
});
