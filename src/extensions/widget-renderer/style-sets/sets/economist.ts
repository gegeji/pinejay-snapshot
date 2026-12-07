import type { StyleSet } from '../types.js';

export const economistStyleSet: StyleSet = {
  id: 'economist',
  number: '01',
  name: '经济学人白底',
  source: '《经济学人》2017 年网页图表规范',
  conditions: [
    '纯白底，顶边一条红线，左上角一块红色小矩形',
    '标题是一句结论，粗黑体，左对齐',
    '重点系列用蓝，其余用灰蓝，红只用于一处批注',
    '数值直接标在图形旁，不用图例',
    '只有竖向或横向一组网格线，零线用黑',
  ],
  colors: [
    { hex: '#006BA2', name: '蓝', use: '重点系列和它的数值', role: 'accent' },
    { hex: '#B7C6CF', name: '灰蓝', use: '其余系列的色块，不放文字', role: null },
    { hex: '#DB444B', name: '批注红', use: '全图只用于一处批注', role: 'series-1' },
    { hex: '#3EBCD2', name: '青', use: '第三个系列的色块，不放文字', role: null },
    { hex: '#E3120B', name: '标记红', use: '顶边红线和左上角红色小矩形', role: null },
    { hex: '#0C0C0C', name: '墨', use: '标题、类别名和零线', role: 'ink' },
    { hex: '#FFFFFF', name: '白', use: '底色', role: 'paper' },
    { hex: '#3F5661', name: '深灰蓝', use: '副题、刻度和其余系列的数值', role: 'ink-muted' },
    { hex: '#758D99', name: '灰', use: '次要线条', role: 'rule' },
    { hex: '#D9E1E6', name: '网格灰', use: '网格线', role: null },
  ],
  maxChromatic: 4,
  fonts: [{ id: 'noto-sans-sc', weights: [400, 700], use: '全部文字，标题和重点类别用 700' }],
  typeScale: '思源黑体。标题 30 粗，副题 17，图内 17 和 16。',
  minFontPx: 16,
  minLineHeight: 1.6,
  suitedFor: '经济、金融、带数量比较的讲解',
  notSuitedFor: '流程、人物关系、艺术史',
  variable: null,
  format: { orientation: 'landscape' },
  icons: 'none',
  drawn: true,
  sample: `<div data-nanoclaw-contract="1" data-nanoclaw-kind="infographic" data-nanoclaw-style="directed" style="display: contents">
  <link rel="stylesheet" href="/assets/fonts/noto-sans-sc/5.3.0-2/font.css" />
  <style>
    :root {
      --w-paper: #FFFFFF;
      --w-ink: #0C0C0C;
      --w-ink-muted: #3F5661;
      --w-rule: #758D99;
      --w-accent: #006BA2;
      --w-series-1: #DB444B;
    }
  </style>
  <section data-nanoclaw-paper="fixed" style="background: var(--w-paper); color: var(--w-ink); font-family: 'Noto Sans SC', sans-serif; max-width: 860px; margin: 0 auto; padding: 0 0 28px; box-sizing: border-box">
    <div style="height: 2px; background: #E3120B"></div>
    <div style="height: 14px; width: 56px; background: #E3120B"></div>
    <div style="padding: 18px 40px 0">
      <h1 style="margin: 0 0 6px; font-size: 30px; font-weight: 700; line-height: 1.33; color: var(--w-ink)">债券越贵，收益率越低</h1>
      <p style="margin: 0; font-size: 17px; line-height: 1.65; color: var(--w-ink-muted)">面值 1000 元、每年付息 30 元的债券，按买入价算出的收益率，%</p>
    </div>
    <div style="padding: 26px 40px 0">
      <div style="display: flex; padding-left: 200px; font-size: 16px; line-height: 1.6; color: var(--w-ink-muted)">
        <div style="width: 150px; flex-shrink: 0">0</div>
        <div style="width: 150px; flex-shrink: 0">1</div>
        <div style="width: 150px; flex-shrink: 0">2</div>
        <div style="width: 150px; flex-shrink: 0">3</div>
        <div>4</div>
      </div>
      <div style="position: relative; display: flex; flex-direction: column; gap: 14px; padding: 14px 0">
        <div style="position: absolute; top: 0; bottom: 0; left: 350px; width: 1px; background: #D9E1E6"></div>
        <div style="position: absolute; top: 0; bottom: 0; left: 500px; width: 1px; background: #D9E1E6"></div>
        <div style="position: absolute; top: 0; bottom: 0; left: 650px; width: 1px; background: #D9E1E6"></div>
        <div style="position: absolute; top: 0; bottom: 0; left: 800px; width: 1px; background: #D9E1E6"></div>
        <div style="position: relative; display: flex; align-items: center">
          <div style="width: 200px; flex-shrink: 0; font-size: 17px; font-weight: 700; line-height: 1.65">以 900 元买入</div>
          <div style="width: 500px; height: 34px; flex-shrink: 0; background: var(--w-accent)"></div>
          <div style="padding: 0 6px 0 10px; background: var(--w-paper); font-size: 17px; font-weight: 700; line-height: 1.65; color: var(--w-accent)">3.33</div>
        </div>
        <div style="position: relative; display: flex; align-items: center">
          <div style="width: 200px; flex-shrink: 0; font-size: 17px; line-height: 1.65">以 1000 元买入</div>
          <div style="width: 450px; height: 34px; flex-shrink: 0; background: #B7C6CF"></div>
          <div style="padding: 0 6px 0 10px; background: var(--w-paper); font-size: 17px; line-height: 1.65; color: var(--w-ink-muted)">3.00</div>
        </div>
        <div style="position: relative; display: flex; align-items: center">
          <div style="width: 200px; flex-shrink: 0; font-size: 17px; line-height: 1.65">以 1100 元买入</div>
          <div style="width: 410px; height: 34px; flex-shrink: 0; background: #B7C6CF"></div>
          <div style="padding: 0 6px 0 10px; background: var(--w-paper); font-size: 17px; line-height: 1.65; color: var(--w-ink-muted)">2.73</div>
        </div>
        <div style="position: absolute; top: 0; bottom: 0; left: 200px; width: 1px; background: var(--w-ink)"></div>
      </div>
    </div>
    <p style="margin: 0; padding: 14px 40px 0 240px; font-size: 16px; line-height: 1.65; color: var(--w-series-1)">便宜 100 元买到同一张债券，每年同样拿 30 元，收益率高出 0.33 个百分点</p>
    <p style="margin: 0; padding: 22px 40px 0; font-size: 16px; line-height: 1.65; color: var(--w-ink-muted)">算法：年息 30 元除以买入价</p>
  </section>
</div>`,
};
