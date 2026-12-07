import type { StyleSet } from '../types.js';

export const nikkeiStyleSet: StyleSet = {
  id: 'nikkei',
  number: '02',
  name: '日经一题一色',
  source: '日本经济新闻 Visual Data 专题页',
  conditions: [
    '纯白底，全图只有一个有彩色的色相，其余都是灰阶',
    '主色只落在要读者看的那一项上',
    '正文行高是字号的两倍，标题用中等字重，不用粗体',
    '大数字用细字重，字号至少是正文的三倍',
    '分隔只用发丝线，没有色块底、卡片和阴影',
  ],
  colors: [
    { hex: '#00735C', name: '主色', use: '要读者看的那一项：大数字、标签和色条的深段', role: 'accent' },
    { hex: '#D9EBE6', name: '主色浅阶', use: '主色那一项色条的浅段，不放文字', role: null },
    { hex: '#1A1A1A', name: '墨', use: '标题和顶边发丝线', role: 'ink' },
    { hex: '#5C5C5C', name: '灰', use: '副题、标签和注释', role: 'ink-muted' },
    { hex: '#8C8C8C', name: '中灰', use: '其余项的大数字和色条深段', role: 'rule' },
    { hex: '#EDEDED', name: '浅灰', use: '其余项色条的浅段，不放文字', role: null },
    { hex: '#FFFFFF', name: '白', use: '底色', role: 'paper' },
    { hex: '#D0D0D0', name: '发丝线灰', use: '栏间和底边的发丝线', role: null },
  ],
  maxChromatic: 1,
  fonts: [{ id: 'noto-sans-sc', weights: [300, 400, 500], use: '标题 500，大数字 300，其余 400' }],
  typeScale: '思源黑体。字号按 1.125 倍递进：16、18、29，大数字 66 细体。',
  minFontPx: 16,
  minLineHeight: 2,
  suitedFor: '两到四项的数量对照、单一结论',
  notSuitedFor: '多系列图表、地图',
  variable: {
    label: '主色',
    options: [
      {
        id: 'green',
        label: '深绿',
        colors: [
          { hex: '#00735C', name: '主色', use: '要读者看的那一项：大数字、标签和色条的深段', role: 'accent' },
          { hex: '#D9EBE6', name: '主色浅阶', use: '主色那一项色条的浅段，不放文字', role: null },
        ],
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
      --w-ink: #1A1A1A;
      --w-ink-muted: #5C5C5C;
      --w-rule: #8C8C8C;
      --w-accent: #00735C;
    }
  </style>
  <section data-nanoclaw-paper="fixed" style="background: var(--w-paper); color: var(--w-ink); font-family: 'Noto Sans SC', sans-serif; font-weight: 400; max-width: 860px; margin: 0 auto; padding: 44px 48px 36px; box-sizing: border-box">
    <h1 style="margin: 0 0 10px; font-size: 29px; font-weight: 500; line-height: 1.52; color: var(--w-ink)">利息不变，买得越贵，收益率越低</h1>
    <p style="margin: 0 0 28px; font-size: 18px; line-height: 2; color: var(--w-ink-muted)">一张面值 1000 元的债券每年付息 30 元。下面三种买入价里，这 30 元占的份额各不相同。</p>
    <div style="display: flex; border-top: 1px solid var(--w-ink); border-bottom: 1px solid #D0D0D0">
      <div style="flex: 1 1 0; padding: 20px 24px 24px 0">
        <div style="font-size: 16px; line-height: 2; color: var(--w-accent)">900 元买入</div>
        <div style="margin-top: 2px; font-size: 66px; font-weight: 300; line-height: 1.15; letter-spacing: -0.02em; color: var(--w-accent)">3.33<span style="font-size: 26px; font-weight: 400; letter-spacing: 0">%</span></div>
        <div style="display: flex; padding-top: 16px"><div style="width: 7px; height: 16px; background: var(--w-accent)"></div><div style="width: 173px; height: 16px; background: #D9EBE6"></div></div>
        <div style="margin-top: 6px; font-size: 16px; line-height: 2; color: var(--w-ink-muted)">30 元 ÷ 900 元</div>
      </div>
      <div style="flex: 1 1 0; padding: 20px 24px 24px; border-left: 1px solid #D0D0D0">
        <div style="font-size: 16px; line-height: 2; color: var(--w-ink-muted)">1000 元买入</div>
        <div style="margin-top: 2px; font-size: 66px; font-weight: 300; line-height: 1.15; letter-spacing: -0.02em; color: var(--w-rule)">3.00<span style="font-size: 26px; font-weight: 400; letter-spacing: 0">%</span></div>
        <div style="display: flex; padding-top: 16px"><div style="width: 7px; height: 16px; background: var(--w-rule)"></div><div style="width: 193px; height: 16px; background: #EDEDED"></div></div>
        <div style="margin-top: 6px; font-size: 16px; line-height: 2; color: var(--w-ink-muted)">30 元 ÷ 1000 元</div>
      </div>
      <div style="flex: 1 1 0; padding: 20px 0 24px 24px; border-left: 1px solid #D0D0D0">
        <div style="font-size: 16px; line-height: 2; color: var(--w-ink-muted)">1100 元买入</div>
        <div style="margin-top: 2px; font-size: 66px; font-weight: 300; line-height: 1.15; letter-spacing: -0.02em; color: var(--w-rule)">2.73<span style="font-size: 26px; font-weight: 400; letter-spacing: 0">%</span></div>
        <div style="display: flex; padding-top: 16px"><div style="width: 7px; height: 16px; background: var(--w-rule)"></div><div style="width: 213px; height: 16px; background: #EDEDED"></div></div>
        <div style="margin-top: 6px; font-size: 16px; line-height: 2; color: var(--w-ink-muted)">30 元 ÷ 1100 元</div>
      </div>
    </div>
    <p style="margin: 28px 0 0; font-size: 16px; line-height: 2; color: var(--w-ink-muted)">色条长度按买入价画，深色一段是每年的 30 元利息。</p>
  </section>
</div>`,
};
