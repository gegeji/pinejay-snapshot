import type { StyleSet, StyleSetColor } from '../types.js';

function group(steps: [string, string, string, string, string], groupName: string): StyleSetColor[] {
  const [faded, pastel, main, heavy, dark] = steps;
  return [
    { hex: faded, name: '淡级', use: `${groupName}最浅一级，大面积铺底，不放文字`, role: null },
    { hex: pastel, name: '浅级', use: `${groupName}第二级，铺底和次要色块，不放文字`, role: null },
    { hex: main, name: '主级', use: `${groupName}中间一级，底部资料来源上方的细线`, role: null },
    { hex: heavy, name: '重级', use: `${groupName}要看的那一项的色条和数值`, role: 'accent' },
    { hex: dark, name: '深级', use: `${groupName}最深一级，需要强调的线条`, role: 'rule' },
  ];
}

const BROWN = group(['#F0D5BE', '#E3BE98', '#C09662', '#9F7544', '#7A522C'], '棕色');

export const twreporterStyleSet: StyleSet = {
  id: 'twreporter',
  number: '10',
  name: '报导者',
  source: '台湾《报导者》开源前端里的色值和文章版式，三张实图的观察',
  conditions: [
    '浅灰底 #F1F1F1，不用白底也不用纸色',
    '标题宋体粗体，正文黑体，行高是字号的两倍',
    '强调色只有一个色相，取它五级里的一级，其余用灰阶',
    '批注用黑色细引线，端点是实心圆点',
    '底部一条强调色细线，下面写资料来源',
  ],
  colors: [
    ...BROWN,
    { hex: '#F1F1F1', name: '浅灰', use: '底色', role: 'paper' },
    { hex: '#BBBBBB', name: '中灰', use: '其余项的色条，不放文字', role: null },
    { hex: '#666666', name: '深灰', use: '其余项的数值和资料来源', role: 'ink-muted' },
    { hex: '#262626', name: '墨', use: '标题、正文、批注和引线', role: 'ink' },
  ],
  maxChromatic: 1,
  fonts: [
    { id: 'noto-serif-sc', weights: [700], use: '标题和大数值' },
    { id: 'noto-sans-sc', weights: [400, 700], use: '正文、标签和批注' },
  ],
  typeScale: '标题思源宋体 32 粗，正文思源黑体 18 和 17。',
  minFontPx: 16,
  minLineHeight: 2,
  suitedFor: '人文、历史、社会议题，文字比图多的讲解',
  notSuitedFor: '',
  variable: {
    label: '棕、红、蓝、绿四组色里取一组',
    options: [
      { id: 'brown', label: '棕', colors: BROWN },
      { id: 'red', label: '红', colors: group(['#F4C6C6', '#F76977', '#F80B28', '#C40D23', '#9B051E'], '红色') },
      { id: 'blue', label: '蓝', colors: group(['#ABDEF4', '#6D9BE0', '#2F58CC', '#143071', '#052142'], '蓝色') },
      { id: 'green', label: '绿', colors: group(['#C4F2DC', '#99ECC9', '#6EE5B5', '#3C927A', '#0E3532'], '绿色') },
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
      --w-paper: #F1F1F1;
      --w-ink: #262626;
      --w-ink-muted: #666666;
      --w-rule: #7A522C;
      --w-accent: #9F7544;
    }
  </style>
  <section data-nanoclaw-paper="fixed" style="background: var(--w-paper); color: var(--w-ink); font-family: 'Noto Sans SC', sans-serif; max-width: 860px; margin: 0 auto; padding: 44px 48px 34px; box-sizing: border-box">
    <h1 style="margin: 0 0 10px; font-family: 'Noto Serif SC', serif; font-size: 32px; font-weight: 700; line-height: 1.38">债券越贵，收益率越低</h1>
    <p style="margin: 0 0 22px; font-size: 18px; line-height: 2; letter-spacing: 0.03em">一张面值 1000 元的债券每年付息 30 元。利息是固定的，变的是你付的价钱。</p>
    <div style="display: flex; flex-direction: column; gap: 16px">
      <div style="display: flex; align-items: center; gap: 14px">
        <div style="width: 150px; flex-shrink: 0; font-size: 17px; font-weight: 700; line-height: 2">900 元买入</div>
        <div style="width: 500px; height: 30px; flex-shrink: 0; background: var(--w-accent)"></div>
        <div style="font-family: 'Noto Serif SC', serif; font-size: 24px; font-weight: 700; line-height: 1.25; color: var(--w-accent)">3.33%</div>
      </div>
      <div style="display: flex; align-items: center; gap: 14px">
        <div style="width: 150px; flex-shrink: 0; font-size: 17px; line-height: 2">1000 元买入</div>
        <div style="width: 450px; height: 30px; flex-shrink: 0; background: #BBBBBB"></div>
        <div style="font-family: 'Noto Serif SC', serif; font-size: 24px; font-weight: 700; line-height: 1.25; color: var(--w-ink-muted)">3.00%</div>
      </div>
      <div style="display: flex; align-items: center; gap: 14px">
        <div style="width: 150px; flex-shrink: 0; font-size: 17px; line-height: 2">1100 元买入</div>
        <div style="width: 410px; height: 30px; flex-shrink: 0; background: #BBBBBB"></div>
        <div style="font-family: 'Noto Serif SC', serif; font-size: 24px; font-weight: 700; line-height: 1.25; color: var(--w-ink-muted)">2.73%</div>
      </div>
      <div style="padding-left: 164px">
        <svg width="250" height="40" viewBox="0 0 250 40" style="display: block"><path d="M246 4V28H14" fill="none" stroke="#262626" /><circle cx="246" cy="4" r="3.5" fill="#262626" /></svg>
      </div>
      <p style="margin: 0; padding-left: 164px; font-size: 17px; line-height: 2">便宜 100 元买到同一张债券，每年同样拿 30 元，<br />收益率高出 0.33 个百分点。</p>
    </div>
    <p style="margin: 22px 0 0; padding-top: 10px; border-top: 1px solid #C09662; font-size: 16px; line-height: 2; color: var(--w-ink-muted)">资料来源：按年息 30 元除以买入价计算</p>
  </section>
</div>`,
};
