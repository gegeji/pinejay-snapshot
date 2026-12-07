import type { StyleSet } from '../types.js';

export const isotypeStyleSet: StyleSet = {
  id: 'isotype',
  number: '08',
  name: 'Isotype 图标计数',
  source: 'Otto Neurath 和 Gerd Arntz 1920 年代在维也纳做的图形统计',
  conditions: [
    '数量用重复的同一个图标表示，一个图标代表固定数量，图上写明',
    '图标大小不变，多就是个数多；从左对齐排成行',
    '图标是平涂剪影，没有渐变、描边和透视',
    '纯白底，黑加两种平涂色',
    '标题用最粗的黑体',
  ],
  colors: [
    { hex: '#FFFFFF', name: '白', use: '底色', role: 'paper' },
    { hex: '#111111', name: '墨', use: '标题、正文和数值', role: 'ink' },
    { hex: '#111111', name: '墨（次要文字）', use: '次要文字也用墨', role: 'ink-muted' },
    { hex: '#111111', name: '墨（分隔线）', use: '行间分隔线', role: 'rule' },
    { hex: '#1F4E5F', name: '青黑', use: '计数图标', role: 'series-1' },
    { hex: '#D1342F', name: '红', use: '第二种计数色块和要看的那个数值', role: 'accent' },
  ],
  maxChromatic: 2,
  fonts: [{ id: 'noto-sans-sc', weights: [400, 900], use: '标题和大数值用 900，其余 400' }],
  typeScale: '思源黑体，标题 900 字重 30，正文 18 和 16。',
  minFontPx: 16,
  minLineHeight: 1.6,
  suitedFor: '能数得出来的东西，人口、件数、钱',
  notSuitedFor: '比例很小的差别、连续变化',
  variable: { label: '图标，从图标库里取', options: null },
  format: { orientation: 'landscape' },
  icons: 'isotype',
  drawn: true,
  sample: `<div data-nanoclaw-contract="1" data-nanoclaw-kind="infographic" data-nanoclaw-style="directed" style="display: contents">
  <link rel="stylesheet" href="/assets/fonts/noto-sans-sc/5.3.0-2/font.css" />
  <style>
    :root {
      --w-paper: #FFFFFF;
      --w-ink: #111111;
      --w-ink-muted: #111111;
      --w-rule: #111111;
      --w-accent: #D1342F;
      --w-series-1: #1F4E5F;
    }
    .iso-row { display: flex; align-items: center; gap: 16px; padding: 16px 0; border-bottom: 1px solid var(--w-rule) }
    .iso-icons { display: flex; gap: 6px; width: 420px; flex-shrink: 0 }
    section svg { display: block; flex-shrink: 0 }
    .iso-interest { width: 26px; height: 16px; flex-shrink: 0; background: var(--w-accent) }
  </style>
  <section data-nanoclaw-paper="fixed" style="background: var(--w-paper); color: var(--w-ink); font-family: 'Noto Sans SC', sans-serif; max-width: 860px; margin: 0 auto; padding: 40px 44px 34px; box-sizing: border-box">
    <h1 style="margin: 0 0 6px; font-size: 30px; font-weight: 900; line-height: 1.33">花的钱越多，同样 30 元利息越不划算</h1>
    <div style="display: flex; align-items: center; gap: 20px; font-size: 17px; line-height: 1.6">
      <div style="display: flex; align-items: center; gap: 8px">
        <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
        <div>一枚代表买入价里的 100 元</div>
      </div>
      <div style="display: flex; align-items: center; gap: 8px">
        <div class="iso-interest"></div>
        <div>每年拿到的 30 元利息</div>
      </div>
    </div>
    <div style="margin-top: 22px; border-top: 2px solid var(--w-rule)">
      <div class="iso-row">
        <div class="iso-icons">
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
        </div>
        <div class="iso-interest"></div>
        <div style="flex: 1 1 0; font-size: 18px; line-height: 1.6">900 元买入</div>
        <div style="font-size: 30px; font-weight: 900; line-height: 1.2; color: var(--w-accent)">3.33%</div>
      </div>
      <div class="iso-row">
        <div class="iso-icons">
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
        </div>
        <div class="iso-interest"></div>
        <div style="flex: 1 1 0; font-size: 18px; line-height: 1.6">1000 元买入</div>
        <div style="font-size: 30px; font-weight: 900; line-height: 1.2">3.00%</div>
      </div>
      <div class="iso-row">
        <div class="iso-icons">
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
          <svg width="26" height="26" style="color: var(--w-series-1)"><use href="#iso-coin" /></svg>
        </div>
        <div class="iso-interest"></div>
        <div style="flex: 1 1 0; font-size: 18px; line-height: 1.6">1100 元买入</div>
        <div style="font-size: 30px; font-weight: 900; line-height: 1.2">2.73%</div>
      </div>
    </div>
    <p style="margin: 22px 0 0; font-size: 16px; line-height: 1.625">红色块在三行里一样大。钱币越多，它相对越小。</p>
  </section>
</div>`,
};
