import type { StyleSet } from '../types.js';

export const ftStyleSet: StyleSet = {
  id: 'ft',
  number: '06',
  name: 'FT',
  source: '《金融时报》图表样式和它公开的 Origami 色板',
  conditions: [
    '底色是 FT 粉 #FFF1E5 或纯白，左上角一段黑色短粗线',
    '标题用宋体，一句结论；其余文字全部黑体',
    '重点用牛津蓝，其余用纸色加深的灰褐，酒红只用于一处批注',
    '只有横向网格线，数值刻度在右侧',
    '数值直接标在柱顶或线尾',
  ],
  colors: [
    { hex: '#FFF1E5', name: 'FT 粉', use: '底色', role: 'paper' },
    { hex: '#33302E', name: '墨', use: '标题、类别名和左上角短粗线', role: 'ink' },
    { hex: '#33302E', name: '墨（基线）', use: '图的基线', role: 'rule' },
    { hex: '#0F5499', name: '牛津蓝', use: '重点那一项的柱或线和它的数值', role: 'accent' },
    { hex: '#CEC2B4', name: '灰褐', use: '其余项的柱或线，不放文字', role: null },
    { hex: '#990F3D', name: '酒红', use: '全图只用于一处批注', role: 'series-1' },
    { hex: '#0D7680', name: '青', use: '需要第二个重点系列时的线', role: 'series-2' },
    { hex: '#66605C', name: '深灰褐', use: '副题、刻度、其余项的数值和资料说明', role: 'ink-muted' },
    { hex: '#E0D3C3', name: '网格线', use: '横向网格线', role: null },
  ],
  maxChromatic: 3,
  fonts: [
    { id: 'noto-serif-sc', weights: [700], use: '标题' },
    { id: 'noto-sans-sc', weights: [400, 700], use: '标题以外的全部文字' },
  ],
  typeScale: '标题思源宋体 30，其余思源黑体 17 和 16。',
  minFontPx: 16,
  minLineHeight: 1.6,
  suitedFor: '经济、金融、时间序列',
  notSuitedFor: '',
  variable: {
    label: '粉底或白底',
    options: [
      {
        id: 'pink',
        label: '粉底',
        warmPaper: true,
        colors: [{ hex: '#FFF1E5', name: 'FT 粉', use: '底色', role: 'paper' }],
      },
      {
        id: 'white',
        label: '白底',
        colors: [{ hex: '#FFFFFF', name: '纯白', use: '底色', role: 'paper' }],
      },
    ],
  },
  format: { orientation: 'landscape' },
  icons: 'none',
  drawn: true,
  sample: `<div data-nanoclaw-contract="1" data-nanoclaw-kind="infographic" data-nanoclaw-style="directed" style="display: contents">
  <link rel="stylesheet" href="/assets/fonts/noto-serif-sc/5.3.0/font.css" />
  <link rel="stylesheet" href="/assets/fonts/noto-sans-sc/5.3.0-2/font.css" />
  <style>
    :root {
      --w-paper: #FFF1E5;
      --w-ink: #33302E;
      --w-ink-muted: #66605C;
      --w-rule: #33302E;
      --w-accent: #0F5499;
      --w-series-1: #990F3D;
    }
  </style>
  <section data-nanoclaw-paper="fixed" style="background: var(--w-paper); color: var(--w-ink); font-family: 'Noto Sans SC', sans-serif; max-width: 860px; margin: 0 auto; padding: 36px 44px 28px; box-sizing: border-box">
    <div style="width: 60px; height: 4px; background: var(--w-ink)"></div>
    <h1 style="margin: 14px 0 6px; font-family: 'Noto Serif SC', serif; font-size: 30px; font-weight: 700; line-height: 1.4">债券越贵，收益率越低</h1>
    <p style="margin: 0; font-size: 17px; line-height: 1.65; color: var(--w-ink-muted)">面值 1000 元、每年付息 30 元的债券，按买入价算出的收益率（%）</p>
    <div style="display: flex; align-items: flex-end; padding-top: 26px">
      <div style="position: relative; flex: 1 1 0; height: 250px; display: flex; align-items: flex-end; justify-content: space-around; padding: 0 40px; border-bottom: 1px solid var(--w-rule)">
        <div style="position: absolute; left: 0; right: 0; bottom: 60px; height: 1px; background: #E0D3C3"></div>
        <div style="position: absolute; left: 0; right: 0; bottom: 120px; height: 1px; background: #E0D3C3"></div>
        <div style="position: absolute; left: 0; right: 0; bottom: 180px; height: 1px; background: #E0D3C3"></div>
        <div style="position: absolute; left: 0; right: 0; bottom: 240px; height: 1px; background: #E0D3C3"></div>
        <div style="position: relative; display: flex; flex-direction: column; align-items: center; gap: 6px">
          <div style="font-size: 18px; font-weight: 700; line-height: 1.6; color: var(--w-accent)">3.33</div>
          <div style="width: 120px; height: 200px; background: var(--w-accent)"></div>
        </div>
        <div style="position: relative; display: flex; flex-direction: column; align-items: center; gap: 6px">
          <div style="font-size: 18px; line-height: 1.6; color: var(--w-ink-muted)">3.00</div>
          <div style="width: 120px; height: 180px; background: #CEC2B4"></div>
        </div>
        <div style="position: relative; display: flex; flex-direction: column; align-items: center; gap: 6px">
          <div style="font-size: 18px; line-height: 1.6; color: var(--w-ink-muted)">2.73</div>
          <div style="width: 120px; height: 164px; background: #CEC2B4"></div>
        </div>
      </div>
      <div style="position: relative; width: 36px; height: 250px; flex-shrink: 0; font-size: 16px; line-height: 1.6; color: var(--w-ink-muted)">
        <div style="position: absolute; left: 8px; bottom: -13px">0</div>
        <div style="position: absolute; left: 8px; bottom: 47px">1</div>
        <div style="position: absolute; left: 8px; bottom: 107px">2</div>
        <div style="position: absolute; left: 8px; bottom: 167px">3</div>
        <div style="position: absolute; left: 8px; bottom: 227px">4</div>
      </div>
    </div>
    <div style="display: flex; justify-content: space-around; padding: 8px 76px 0 40px; font-size: 17px; line-height: 1.65">
      <div style="width: 160px; flex-shrink: 0; text-align: center; font-weight: 700">900 元买入</div>
      <div style="width: 160px; flex-shrink: 0; text-align: center">1000 元买入</div>
      <div style="width: 160px; flex-shrink: 0; text-align: center">1100 元买入</div>
    </div>
    <p style="margin: 16px 0 0; font-size: 16px; line-height: 1.65; color: var(--w-series-1)">便宜 100 元买到同一张债券，收益率高出 0.33 个百分点</p>
    <p style="margin: 14px 0 0; font-size: 16px; line-height: 1.65; color: var(--w-ink-muted)">算法：年息 30 元除以买入价</p>
  </section>
</div>`,
};
