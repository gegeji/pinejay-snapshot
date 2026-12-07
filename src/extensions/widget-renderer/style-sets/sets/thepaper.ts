import type { StyleSet } from '../types.js';

export const thepaperStyleSet: StyleSet = {
  id: 'thepaper',
  number: '11',
  name: '澎湃美数课',
  source: '澎湃新闻美数课栏目 2026 年 10 月到 11 月的九张图卡',
  conditions: [
    '竖版，白底；多数带一圈主题色实色边框，少数不带',
    '标题在左上，最粗的黑体，两行，是结论或一个问题',
    '一块主题色的名牌，在右上或右下',
    '颜色饱和度高，数值粗体直接标在图形旁',
    '重点一行用另一个对比色标出，隔行用主题色的浅阶铺底',
    '左下灰色的数据来源，有注就写在旁边',
  ],
  colors: [
    { hex: '#2E9BEA', name: '天蓝', use: '主题色：边框和名牌', role: 'accent' },
    { hex: '#206EA8', name: '深蓝', use: '见过的边框色，还没有调好的对比色', role: null },
    { hex: '#7A3FF2', name: '紫', use: '见过的边框色，和粉红成对时见可变项', role: null },
    { hex: '#F06462', name: '珊瑚红', use: '见过的边框色，还没有调好的对比色', role: null },
    { hex: '#FFC72C', name: '黄', use: '见过的边框色，还没有调好的对比色', role: null },
    { hex: '#F47A20', name: '橙', use: '见过的图内主色，对白底不够 3:1，不放文字', role: null },
    { hex: '#F0508E', name: '粉红', use: '见过的对比色，和紫成对时见可变项', role: null },
    { hex: '#FFFFFF', name: '白', use: '底色和名牌上的字', role: 'paper' },
    { hex: '#1A1A1A', name: '墨', use: '标题、标签和数值', role: 'ink' },
    { hex: '#5E5E5E', name: '灰', use: '数据来源和注', role: 'ink-muted' },
    { hex: '#8A8A8A', name: '中灰', use: '表格首尾线以外的次要线条', role: 'rule' },
    { hex: '#D9D9D9', name: '隔线', use: '行间细线，不放文字', role: null },
    { hex: '#FFD54F', name: '对比色', use: '条形和重点一行的色块，不放文字', role: null },
    { hex: '#DCEEFB', name: '浅阶', use: '隔行和说明块的铺底', role: null },
  ],
  maxChromatic: 2,
  fonts: [{ id: 'noto-sans-sc', weights: [400, 700, 900], use: '标题 900，名牌和数值 700，其余 400' }],
  typeScale: '思源黑体，标题 900 字重，两行。整张宽 900 时：标题 60，名牌 28，说明块和标签 30，数值 44 粗，来源 24。',
  minFontPx: 16,
  minLineHeight: 1.6,
  suitedFor: '排行、分组对照、多行数据、走势小多图',
  notSuitedFor: '只有一个数字的内容',
  variable: {
    label: '主题色和对比色的搭配',
    options: [
      {
        id: 'sky-blue-yellow',
        label: '天蓝配黄',
        colors: [
          { hex: '#2E9BEA', name: '天蓝', use: '主题色：边框和名牌', role: 'accent' },
          { hex: '#FFD54F', name: '对比色', use: '条形和重点一行的色块，不放文字', role: null },
          { hex: '#DCEEFB', name: '浅阶', use: '隔行和说明块的铺底', role: null },
        ],
      },
      {
        id: 'purple-pink',
        label: '紫配粉红',
        colors: [
          { hex: '#7A3FF2', name: '紫', use: '主题色：边框、名牌和其余行的条形', role: 'accent' },
          { hex: '#F0508E', name: '对比色', use: '重点一行的色块和描边，不放文字', role: null },
          { hex: '#EFEAFE', name: '浅阶', use: '隔行和说明块的铺底', role: null },
        ],
      },
    ],
  },
  format: { orientation: 'portrait', aspect: [1.25, 1.334] },
  icons: 'none',
  drawn: true,
  sample: `<div data-nanoclaw-contract="1" data-nanoclaw-kind="infographic" data-nanoclaw-style="directed" style="display: contents">
  <link rel="stylesheet" href="/assets/fonts/noto-sans-sc/5.3.0-2/font.css" />
  <style>
    :root {
      --w-paper: #FFFFFF;
      --w-ink: #1A1A1A;
      --w-ink-muted: #5E5E5E;
      --w-rule: #8A8A8A;
      --w-accent: #2E9BEA;
    }
    .tp-label { font-size: 30px; line-height: 1.6 }
    .tp-row { display: flex; align-items: center; gap: 16px; margin-top: 10px }
    .tp-bar { height: 72px; flex-shrink: 0; background: #FFD54F }
    .tp-value { font-size: 44px; font-weight: 700; line-height: 1.2 }
  </style>
  <section data-nanoclaw-paper="fixed" style="display: flex; flex-direction: column; width: 100%; aspect-ratio: 900 / 1160; box-sizing: border-box; border: 20px solid var(--w-accent); padding: 52px 48px 44px; background: var(--w-paper); color: var(--w-ink); font-family: 'Noto Sans SC', sans-serif">
    <div style="display: flex; align-items: flex-start; justify-content: space-between; gap: 24px">
      <h1 style="margin: 0; font-size: 60px; font-weight: 900; line-height: 1.3">同一张债券，<br />买得越贵收益率越低</h1>
      <div style="flex-shrink: 0; padding: 6px 16px; border-radius: 8px; background: var(--w-accent); color: var(--w-paper); font-size: 28px; font-weight: 700; line-height: 1.6">经济与投资</div>
    </div>
    <div style="align-self: flex-start; margin-top: 40px; padding: 12px 20px; border-radius: 10px; background: #DCEEFB; font-size: 30px; font-weight: 700; line-height: 1.6">面值 1000 元，年息 30 元</div>
    <div style="display: flex; flex-direction: column; gap: 56px; margin-top: 64px">
      <div>
        <div class="tp-label">900 元买入</div>
        <div class="tp-row"><div class="tp-bar" style="width: 560px"></div><div class="tp-value">3.33</div></div>
      </div>
      <div>
        <div class="tp-label">1000 元买入</div>
        <div class="tp-row"><div class="tp-bar" style="width: 504px"></div><div class="tp-value">3.00</div></div>
      </div>
      <div>
        <div class="tp-label">1100 元买入</div>
        <div class="tp-row"><div class="tp-bar" style="width: 459px"></div><div class="tp-value">2.73</div></div>
      </div>
    </div>
    <div style="flex: 1 1 auto"></div>
    <p style="margin: 0; font-size: 24px; line-height: 1.6; color: var(--w-ink-muted)">数据来源：年息除以买入价</p>
  </section>
</div>`,
};
