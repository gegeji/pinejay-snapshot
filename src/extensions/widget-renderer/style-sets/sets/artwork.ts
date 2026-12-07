import type { StyleSet } from '../types.js';

export const artworkStyleSet: StyleSet = {
  id: 'artwork',
  number: '09',
  name: '作品图版',
  source: 'V&A、Getty、Smithsonian 三份展签写作与排版规范，国标《文物展品标牌》',
  conditions: [
    '作品图是馆方原图，不改色、不拉伸，占版面四成以上',
    '底色只用白或中性灰，全图除作品外没有彩色',
    '图上只放编号圆点，文字全部在图外的纯色底上',
    '标题是一句结论；解说一到三条，每条先说图上看得见的',
    '有基本信息栏：题名、年代、作者或产地、材质尺寸、藏地和馆藏号、图片授权',
  ],
  colors: [
    { hex: '#FFFFFF', name: '白', use: '底色和图上编号圆点的底', role: 'paper' },
    { hex: '#111111', name: '墨', use: '标题、解说和基本信息', role: 'ink' },
    { hex: '#111111', name: '墨（编号）', use: '编号圆点的边和数字', role: 'accent' },
    { hex: '#111111', name: '墨（分隔线）', use: '基本信息栏上方的细线', role: 'rule' },
    { hex: '#6B6B6B', name: '灰', use: '图片来源和授权', role: 'ink-muted' },
    { hex: '#EDEDEB', name: '衬底', use: '作品图周围的衬底，不放文字', role: null },
  ],
  maxChromatic: 0,
  fonts: [
    { id: 'noto-serif-sc', weights: [700], use: '标题' },
    { id: 'noto-sans-sc', weights: [400, 700], use: '解说、编号和基本信息' },
  ],
  typeScale: '标题思源宋体 30，解说和基本信息思源黑体 17 和 16。解说合计不超过 100 字。',
  minFontPx: 16,
  minLineHeight: 1.6,
  suitedFor: '美术课的单件作品、局部细看、两件对比',
  notSuitedFor: '没有作品图的内容',
  variable: {
    label: '骨架，按内容选',
    options: [
      { id: 'single-numbered', label: '单件带编号' },
      { id: 'image-above-text', label: '上图下文' },
      { id: 'full-and-detail', label: '全图加局部' },
      { id: 'side-by-side', label: '两件并排' },
      { id: 'scroll-segments', label: '长卷分段' },
    ],
  },
  format: { orientation: 'any' },
  icons: 'none',
  drawn: false,
  sample: `<div data-nanoclaw-contract="1" data-nanoclaw-kind="art" data-nanoclaw-style="visual-art" style="display: contents">
  <link rel="stylesheet" href="/assets/fonts/noto-serif-sc/5.3.0/font.css" />
  <link rel="stylesheet" href="/assets/fonts/noto-sans-sc/5.3.0-2/font.css" />
  <style>
    :root {
      --w-paper: #FFFFFF;
      --w-ink: #111111;
      --w-ink-muted: #6B6B6B;
      --w-rule: #111111;
      --w-accent: #111111;
    }
    .art-dot { display: flex; align-items: center; justify-content: center; width: 28px; height: 28px; box-sizing: border-box; border: 1px solid var(--w-accent); border-radius: 14px; background: var(--w-paper); color: var(--w-accent); font-size: 16px; font-weight: 700; line-height: 1.6 }
  </style>
  <section data-nanoclaw-paper="fixed" style="display: flex; align-items: flex-start; gap: 40px; background: var(--w-paper); color: var(--w-ink); font-family: 'Noto Sans SC', sans-serif; max-width: 860px; margin: 0 auto; padding: 40px 44px; box-sizing: border-box">
    <div style="position: relative; width: 380px; flex-shrink: 0; aspect-ratio: 419 / 624; background: #EDEDEB">
      <div class="art-dot" style="position: absolute; left: 262px; top: 150px">1</div>
      <div class="art-dot" style="position: absolute; left: 86px; top: 290px">2</div>
      <div class="art-dot" style="position: absolute; left: 244px; top: 478px">3</div>
    </div>
    <div style="flex: 1 1 0; min-width: 0">
      <h1 style="margin: 0 0 22px; font-family: 'Noto Serif SC', serif; font-size: 30px; font-weight: 700; line-height: 1.47">左脚迈出去了，身体却没有跟着动</h1>
      <div style="display: flex; flex-direction: column; gap: 14px; font-size: 17px; line-height: 1.7">
        <div style="display: flex; align-items: flex-start; gap: 12px"><div class="art-dot" style="flex-shrink: 0">1</div><div>头、胸口和双腿都正对着我们，肩膀和胯是两条水平线。</div></div>
        <div style="display: flex; align-items: flex-start; gap: 12px"><div class="art-dot" style="flex-shrink: 0">2</div><div>双臂贴着身体垂下，双手握拳，紧靠在大腿外侧。</div></div>
        <div style="display: flex; align-items: flex-start; gap: 12px"><div class="art-dot" style="flex-shrink: 0">3</div><div>左脚在前，两只脚掌都平踩着地，重量平均落在两条腿上。</div></div>
      </div>
      <div style="margin-top: 22px; padding-top: 14px; border-top: 1px solid var(--w-rule); font-size: 16px; line-height: 1.69">
        <div style="font-weight: 700">青年立像（库罗斯）</div>
        <div>约公元前 590 至 580 年<br />希腊，阿提卡<br />纳克索斯大理石，高 194.6 厘米<br />纽约大都会艺术博物馆，馆藏号 32.11.1</div>
        <div style="padding-top: 6px; color: var(--w-ink-muted)">图片：大都会艺术博物馆开放获取，公有领域</div>
      </div>
    </div>
  </section>
</div>`,
};
