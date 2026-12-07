import type { StyleSet } from '../types.js';

export const swissStyleSet: StyleSet = {
  id: 'swiss',
  number: '03',
  name: '瑞士网格',
  source: '1950 年代瑞士国际主义平面设计，Müller-Brockmann 的网格海报',
  conditions: [
    '只有白、黑和恰好一个强调色，强调色有一整块平涂色面',
    '版面按三栏网格不对称划分，色面占一栏，内容占两栏',
    '标题和大数字的字重不超过 300，全部无衬线，左对齐',
    '分隔只用黑色发丝线，表格就是图形',
    '没有灰色文字，没有圆角、图标和插画',
  ],
  colors: [
    { hex: '#FFFFFF', name: '白', use: '底色和色面上的文字', role: 'paper' },
    { hex: '#000000', name: '黑', use: '全部正文和数字', role: 'ink' },
    { hex: '#000000', name: '黑（次要文字）', use: '次要文字也用黑，本套没有灰色文字', role: 'ink-muted' },
    { hex: '#000000', name: '黑（发丝线）', use: '表格的首尾线和分隔', role: 'rule' },
    { hex: '#1437C8', name: '钴蓝', use: '整块色面和表内要看的那一行', role: 'accent' },
    { hex: '#BDBDBD', name: '次级线', use: '表格内部行线，不放文字', role: null },
  ],
  maxChromatic: 1,
  fonts: [
    {
      id: 'noto-sans-sc',
      weights: [300, 400],
      use: '标题、主数字和表内数字 300（规格里主数字是 200，字库最细 300），正文 400',
    },
  ],
  typeScale: '思源黑体，只用 200、300、400 三档。标题 36，表内数字 28，正文 17 和 16，主数字 168。',
  minFontPx: 16,
  minLineHeight: 1.6,
  suitedFor: '一个核心数字或一句核心结论、定义、对照表',
  notSuitedFor: '需要多种颜色编码的图',
  variable: {
    label: '强调色；色面在左或在上',
    options: [
      {
        id: 'cobalt-left',
        label: '钴蓝，色面在左',
        colors: [{ hex: '#1437C8', name: '钴蓝', use: '整块色面和表内要看的那一行', role: 'accent' }],
      },
      {
        id: 'cobalt-top',
        label: '钴蓝，色面在上',
        colors: [{ hex: '#1437C8', name: '钴蓝', use: '整块色面和表内要看的那一行', role: 'accent' }],
      },
    ],
  },
  format: { orientation: 'landscape' },
  icons: 'none',
  drawn: true,
  sample: `<div data-nanoclaw-contract="1" data-nanoclaw-kind="infographic" data-nanoclaw-style="directed" style="display: contents">
  <link rel="stylesheet" href="/assets/fonts/noto-sans-sc/5.3.0-2/font.css" />
  <style>
    :root {
      --w-paper: #FFFFFF;
      --w-ink: #000000;
      --w-ink-muted: #000000;
      --w-rule: #000000;
      --w-accent: #1437C8;
    }
  </style>
  <section data-nanoclaw-paper="fixed" style="display: flex; background: var(--w-paper); color: var(--w-ink); font-family: 'Noto Sans SC', sans-serif; font-weight: 400; max-width: 860px; margin: 0 auto; box-sizing: border-box">
    <div style="width: 33.333%; flex-shrink: 0; box-sizing: border-box; display: flex; flex-direction: column; justify-content: space-between; gap: 40px; padding: 40px 32px 36px; background: var(--w-accent); color: var(--w-paper)">
      <p style="margin: 0; font-size: 17px; line-height: 1.65">债券<br />价格与收益率</p>
      <div>
        <div style="font-size: 168px; font-weight: 300; line-height: 0.95; letter-spacing: -0.04em">30</div>
        <p style="margin: 14px 0 0; font-size: 17px; line-height: 1.65">元。每年的利息，<br />无论你花多少钱买入。</p>
      </div>
    </div>
    <div style="flex: 1 1 0; min-width: 0; padding: 40px 44px 36px">
      <h1 style="margin: 0 0 36px; font-size: 36px; font-weight: 300; line-height: 1.39">价格变了，利息没变，<br />所以收益率变了。</h1>
      <div style="font-size: 16px; line-height: 1.625">
        <div style="display: flex; padding: 8px 0; border-top: 1px solid var(--w-rule)">
          <div style="width: 150px; flex-shrink: 0">买入价，元</div>
          <div style="width: 190px; flex-shrink: 0">算式</div>
          <div style="flex: 1 1 0; text-align: right">收益率，%</div>
        </div>
        <div style="display: flex; align-items: baseline; padding: 12px 0; border-top: 1px solid var(--w-rule); color: var(--w-accent)">
          <div style="width: 150px; flex-shrink: 0; font-size: 28px; font-weight: 300; line-height: 1.36">900</div>
          <div style="width: 190px; flex-shrink: 0; font-size: 17px; line-height: 1.65">30 ÷ 900</div>
          <div style="flex: 1 1 0; text-align: right; font-size: 28px; font-weight: 300; line-height: 1.36">3.33</div>
        </div>
        <div style="display: flex; align-items: baseline; padding: 12px 0; border-top: 1px solid #BDBDBD">
          <div style="width: 150px; flex-shrink: 0; font-size: 28px; font-weight: 300; line-height: 1.36">1000</div>
          <div style="width: 190px; flex-shrink: 0; font-size: 17px; line-height: 1.65">30 ÷ 1000</div>
          <div style="flex: 1 1 0; text-align: right; font-size: 28px; font-weight: 300; line-height: 1.36">3.00</div>
        </div>
        <div style="display: flex; align-items: baseline; padding: 12px 0; border-top: 1px solid #BDBDBD; border-bottom: 1px solid var(--w-rule)">
          <div style="width: 150px; flex-shrink: 0; font-size: 28px; font-weight: 300; line-height: 1.36">1100</div>
          <div style="width: 190px; flex-shrink: 0; font-size: 17px; line-height: 1.65">30 ÷ 1100</div>
          <div style="flex: 1 1 0; text-align: right; font-size: 28px; font-weight: 300; line-height: 1.36">2.73</div>
        </div>
      </div>
      <p style="margin: 36px 0 0; font-size: 16px; line-height: 1.75">面值 1000 元、票面利率 3% 的债券。</p>
    </div>
  </section>
</div>`,
};
