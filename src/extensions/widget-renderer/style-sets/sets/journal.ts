import type { StyleSet } from '../types.js';

export const journalStyleSet: StyleSet = {
  id: 'journal',
  number: '04',
  name: '期刊图版',
  source: '《自然》《科学》等期刊的多面板插图惯例，Okabe-Ito 色盲友好色板',
  conditions: [
    '纯白底，两到四个面板，各有粗体小写字母编号',
    '图上没有标题，结论写在图下方的图注第一句，粗体',
    '图注用宋体，图内文字用黑体，全部黑字',
    '坐标轴是黑色细线带外向刻度，没有网格线和边框',
    '颜色只取自色盲友好色板，重点一种，其余一种',
  ],
  colors: [
    { hex: '#000000', name: '黑', use: '全部文字、坐标轴和刻度', role: 'ink' },
    { hex: '#000000', name: '黑（次要文字）', use: '本套全部黑字，次要文字也用黑', role: 'ink-muted' },
    { hex: '#000000', name: '黑（坐标轴）', use: '坐标轴、刻度和图注上方的细线', role: 'rule' },
    { hex: '#0072B2', name: '蓝', use: '其余数据的线和点', role: 'series-1' },
    { hex: '#D55E00', name: '橙', use: '重点那一处的点、线和它的标注', role: 'accent' },
    { hex: '#009E73', name: '绿', use: '需要第二种其余色时的线和点', role: 'series-2' },
    { hex: '#CC79A7', name: '紫红', use: '需要第三种其余色时的线和点', role: 'series-3' },
    { hex: '#9A9A9A', name: '辅助灰', use: '引线和辅助线，不放文字', role: null },
    { hex: '#FFFFFF', name: '白', use: '底色和空心点的填充', role: 'paper' },
  ],
  maxChromatic: 2,
  fonts: [
    { id: 'noto-sans-sc', weights: [400, 700], use: '图内文字和面板编号' },
    { id: 'noto-serif-sc', weights: [400, 700], use: '图注，第一句粗体' },
  ],
  typeScale: '图内思源黑体 16，面板编号 22 粗；图注思源宋体 17，行高 30。',
  minFontPx: 16,
  minLineHeight: 1.6,
  suitedFor: '函数关系、实验和机制、需要两三个角度看同一件事',
  notSuitedFor: '一句话就能说完的单一结论',
  variable: {
    label: '面板数量和排法',
    options: [
      { id: 'two-side-by-side', label: '两个面板左右排' },
      { id: 'two-stacked', label: '两个面板上下排' },
      { id: 'three-in-row', label: '三个面板一排' },
      { id: 'two-by-two', label: '四个面板两行两列' },
    ],
  },
  format: { orientation: 'landscape' },
  icons: 'none',
  drawn: true,
  sample: `<div data-nanoclaw-contract="1" data-nanoclaw-kind="infographic" data-nanoclaw-style="directed" style="display: contents">
  <link rel="stylesheet" href="/assets/fonts/noto-sans-sc/5.3.0-2/font.css" />
  <link rel="stylesheet" href="/assets/fonts/noto-serif-sc/5.3.0/font.css" />
  <style>
    :root {
      --w-paper: #FFFFFF;
      --w-ink: #000000;
      --w-ink-muted: #000000;
      --w-rule: #000000;
      --w-accent: #D55E00;
      --w-series-1: #0072B2;
    }
  </style>
  <section data-nanoclaw-paper="fixed" style="background: var(--w-paper); color: var(--w-ink); font-family: 'Noto Sans SC', sans-serif; max-width: 860px; margin: 0 auto; padding: 36px 44px 32px; box-sizing: border-box">
    <div style="display: flex; align-items: flex-start; gap: 28px">
      <div style="width: 400px; flex-shrink: 0">
        <div style="display: flex; align-items: baseline; gap: 10px; margin-bottom: 4px">
          <div style="font-size: 22px; font-weight: 700; line-height: 1.6">a</div>
          <div style="font-size: 16px; line-height: 1.625">收益率，%</div>
        </div>
        <svg width="400" height="270" viewBox="0 0 400 270" role="img" aria-label="买入价与收益率" style="display: block">
          <path d="M50 14V220H360" fill="none" stroke="#000000" stroke-width="1.2" />
          <path d="M44 205.7H50M44 134.3H50M44 62.9H50M125 220V226M200 220V226M275 220V226M350 220V226M50 220V226" fill="none" stroke="#000000" stroke-width="1.2" />
          <path d="M50 27.1L87.5 58.7L125 86.7L162.5 111.7L200 134.3L237.5 154.7L275 173.3L312.5 190.1L350 205.7" fill="none" stroke="#0072B2" stroke-width="2.4" stroke-linejoin="round" />
          <path d="M125 86.7V220M50 86.7H125" fill="none" stroke="#D55E00" stroke-dasharray="3 3" />
          <circle cx="125" cy="86.7" r="5.5" fill="#D55E00" />
          <circle cx="200" cy="134.3" r="5" fill="#FFFFFF" stroke="#0072B2" stroke-width="2" />
          <circle cx="275" cy="173.3" r="5" fill="#FFFFFF" stroke="#0072B2" stroke-width="2" />
          <g>
            <text x="38" y="211" text-anchor="end" style="font-family: 'Noto Sans SC', sans-serif; font-size: 16px; fill: #000000">2.5</text>
            <text x="38" y="140" text-anchor="end" style="font-family: 'Noto Sans SC', sans-serif; font-size: 16px; fill: #000000">3.0</text>
            <text x="38" y="68" text-anchor="end" style="font-family: 'Noto Sans SC', sans-serif; font-size: 16px; fill: #000000">3.5</text>
            <text x="50" y="246" text-anchor="middle" style="font-family: 'Noto Sans SC', sans-serif; font-size: 16px; fill: #000000">800</text>
            <text x="125" y="246" text-anchor="middle" style="font-family: 'Noto Sans SC', sans-serif; font-size: 16px; fill: #000000">900</text>
            <text x="200" y="246" text-anchor="middle" style="font-family: 'Noto Sans SC', sans-serif; font-size: 16px; fill: #000000">1000</text>
            <text x="275" y="246" text-anchor="middle" style="font-family: 'Noto Sans SC', sans-serif; font-size: 16px; fill: #000000">1100</text>
            <text x="350" y="246" text-anchor="middle" style="font-family: 'Noto Sans SC', sans-serif; font-size: 16px; fill: #000000">1200</text>
            <text x="136" y="80" style="font-family: 'Noto Sans SC', sans-serif; font-size: 16px; fill: #D55E00">900 元买入，3.33%</text>
            <text x="210" y="126" style="font-family: 'Noto Sans SC', sans-serif; font-size: 16px; fill: #000000">面值，3.00%</text>
            <text x="285" y="166" style="font-family: 'Noto Sans SC', sans-serif; font-size: 16px; fill: #000000">2.73%</text>
          </g>
        </svg>
        <div style="padding-left: 50px; text-align: center; font-size: 16px; line-height: 1.625">买入价，元</div>
      </div>
      <div style="flex: 1 1 0; min-width: 0">
        <div style="display: flex; align-items: baseline; gap: 10px; margin-bottom: 14px">
          <div style="font-size: 22px; font-weight: 700; line-height: 1.6">b</div>
          <div style="font-size: 16px; line-height: 1.625">想要的收益率对应的价格，元</div>
        </div>
        <div style="border-left: 1.2px solid var(--w-rule); font-size: 16px; line-height: 1.625">
          <div style="display: flex; align-items: center; height: 48px">
            <div style="width: 16px; height: 1px; flex-shrink: 0; background: #9A9A9A"></div>
            <div style="width: 11px; height: 11px; flex-shrink: 0; border-radius: 50%; background: var(--w-series-1)"></div>
            <div style="padding-left: 10px">5% 要 600</div>
          </div>
          <div style="display: flex; align-items: center; height: 48px">
            <div style="width: 40px; height: 1px; flex-shrink: 0; background: #9A9A9A"></div>
            <div style="width: 11px; height: 11px; flex-shrink: 0; border-radius: 50%; background: var(--w-series-1)"></div>
            <div style="padding-left: 10px">4% 要 750</div>
          </div>
          <div style="display: flex; align-items: center; height: 48px">
            <div style="width: 80px; height: 1px; flex-shrink: 0; background: #9A9A9A"></div>
            <div style="width: 11px; height: 11px; flex-shrink: 0; border-radius: 50%; background: var(--w-accent)"></div>
            <div style="padding-left: 10px; color: var(--w-accent)">3% 要 1000，即面值</div>
          </div>
          <div style="display: flex; align-items: center; height: 48px">
            <div style="width: 160px; height: 1px; flex-shrink: 0; background: #9A9A9A"></div>
            <div style="width: 11px; height: 11px; flex-shrink: 0; border-radius: 50%; background: var(--w-series-1)"></div>
            <div style="padding-left: 10px">2% 要 1500</div>
          </div>
        </div>
      </div>
    </div>
    <p style="margin: 20px 0 0; padding-top: 12px; border-top: 1px solid var(--w-rule); font-family: 'Noto Serif SC', serif; font-size: 17px; line-height: 1.76">
      <span style="font-weight: 700">图 1&#12288;债券价格与收益率反向变动。a</span>，面值 1000 元、年息 30 元的债券在不同买入价下的收益率，橙点为以 900 元买入。<span style="font-weight: 700">b</span>，要得到指定收益率，买入价必须落在的位置；市场利率升到 4% 时，这张债券跌到 750 元才有人买。
    </p>
  </section>
</div>`,
};
