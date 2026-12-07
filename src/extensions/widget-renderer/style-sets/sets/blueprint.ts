import type { StyleSet } from '../types.js';

export const blueprintStyleSet: StyleSet = {
  id: 'blueprint',
  number: '05',
  name: '工程蓝图',
  source: '机械和建筑制图图纸',
  conditions: [
    '方格底纹，整张有粗线图框，右下角有标题栏',
    '全图只用一种蓝，图形是线框，至多一处实心',
    '连接线只走水平和垂直，带箭头',
    '至少一条带端线和箭头的尺寸线，用来标一段范围',
    '编号和栏目名用等宽字体，说明文字用黑体',
  ],
  colors: [
    { hex: '#FFFFFF', name: '白', use: '底色、框内底和实心框里的文字', role: 'paper' },
    { hex: '#DDE8F6', name: '格线', use: '方格底纹，不放文字', role: null },
    { hex: '#1D4E9E', name: '线条蓝', use: '图框、线框、箭头、尺寸线和唯一一处实心', role: 'accent' },
    { hex: '#1D4E9E', name: '线条蓝（分隔线）', use: '标题栏的格线', role: 'rule' },
    { hex: '#1D4E9E', name: '线条蓝（编号）', use: '等宽的编号和栏目名', role: 'ink-muted' },
    { hex: '#143A78', name: '文字深蓝', use: '标题和说明文字', role: 'ink' },
  ],
  maxChromatic: 1,
  fonts: [
    { id: 'ibm-plex-mono', weights: [400, 600], use: '编号和栏目名' },
    { id: 'noto-sans-sc', weights: [400, 500], use: '标题 500，说明文字 400' },
  ],
  typeScale: 'IBM Plex Mono 配思源黑体。标题 28，图内 17 和 16。',
  minFontPx: 16,
  minLineHeight: 1.6,
  suitedFor: '系统流程、结构剖面、工艺步骤、协议时序',
  notSuitedFor: '其他一切题材，不参与全局轮换',
  variable: null,
  format: { orientation: 'landscape' },
  icons: 'none',
  drawn: true,
  sample: `<div data-nanoclaw-contract="1" data-nanoclaw-kind="infographic" data-nanoclaw-style="directed" style="display: contents">
  <link rel="stylesheet" href="/assets/fonts/ibm-plex-mono/5.3.0/font.css" />
  <link rel="stylesheet" href="/assets/fonts/noto-sans-sc/5.3.0-2/font.css" />
  <style>
    :root {
      --w-paper: #FFFFFF;
      --w-ink: #143A78;
      --w-ink-muted: #1D4E9E;
      --w-rule: #1D4E9E;
      --w-accent: #1D4E9E;
    }
  </style>
  <section data-nanoclaw-paper="fixed" style="position: relative; background: var(--w-paper); color: var(--w-ink); font-family: 'Noto Sans SC', sans-serif; max-width: 860px; margin: 0 auto; padding: 20px; box-sizing: border-box">
    <svg aria-hidden="true" style="position: absolute; top: 0; left: 0; width: 100%; height: 100%; display: block">
      <defs>
        <pattern id="bp-grid" width="20" height="20" patternUnits="userSpaceOnUse">
          <rect width="1" height="20" fill="#DDE8F6" />
          <rect width="20" height="1" fill="#DDE8F6" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill="url(#bp-grid)" />
    </svg>
    <div style="position: relative; display: flex; flex-direction: column; gap: 30px; padding: 26px 16px 0; border: 2px solid var(--w-accent)">
      <div>
        <div style="font-family: 'IBM Plex Mono', monospace; font-size: 16px; line-height: 1.6; letter-spacing: 0.04em; color: var(--w-ink-muted)">Sheet 02 / delivery sequence</div>
        <h1 style="margin: 4px 0 0; font-size: 28px; font-weight: 500; line-height: 1.36; color: var(--w-ink)">一段讲解要过五个检查点才到你手机上</h1>
      </div>
      <div style="display: flex; align-items: center">
        <div style="width: 136px; height: 108px; flex-shrink: 0; box-sizing: border-box; padding: 10px 8px; border: 1.5px solid var(--w-accent); background: var(--w-paper)">
          <div style="font-family: 'IBM Plex Mono', monospace; font-size: 16px; font-weight: 600; line-height: 1.6; color: var(--w-ink-muted)">01</div>
          <div style="margin-top: 4px; font-size: 17px; line-height: 1.6">导师写出讲解</div>
        </div>
        <svg width="26" height="14" viewBox="0 0 26 14" style="flex-shrink: 0; display: block"><path d="M0 7H24M17 2L24 7L17 12" fill="none" stroke="#1D4E9E" stroke-width="1.5" /></svg>
        <div style="width: 136px; height: 108px; flex-shrink: 0; box-sizing: border-box; padding: 10px 8px; border: 1.5px solid var(--w-accent); background: var(--w-paper)">
          <div style="font-family: 'IBM Plex Mono', monospace; font-size: 16px; font-weight: 600; line-height: 1.6; color: var(--w-ink-muted)">02</div>
          <div style="margin-top: 4px; font-size: 17px; line-height: 1.6">核对学习者，账本里预留</div>
        </div>
        <svg width="26" height="14" viewBox="0 0 26 14" style="flex-shrink: 0; display: block"><path d="M0 7H24M17 2L24 7L17 12" fill="none" stroke="#1D4E9E" stroke-width="1.5" /></svg>
        <div style="width: 136px; height: 108px; flex-shrink: 0; box-sizing: border-box; padding: 10px 8px; border: 1.5px solid var(--w-accent); background: var(--w-accent); color: var(--w-paper)">
          <div style="font-family: 'IBM Plex Mono', monospace; font-size: 16px; font-weight: 600; line-height: 1.6">03</div>
          <div style="margin-top: 4px; font-size: 17px; line-height: 1.6">发到 Telegram 话题</div>
        </div>
        <svg width="26" height="14" viewBox="0 0 26 14" style="flex-shrink: 0; display: block"><path d="M0 7H24M17 2L24 7L17 12" fill="none" stroke="#1D4E9E" stroke-width="1.5" /></svg>
        <div style="width: 136px; height: 108px; flex-shrink: 0; box-sizing: border-box; padding: 10px 8px; border: 1.5px solid var(--w-accent); background: var(--w-paper)">
          <div style="font-family: 'IBM Plex Mono', monospace; font-size: 16px; font-weight: 600; line-height: 1.6; color: var(--w-ink-muted)">04</div>
          <div style="margin-top: 4px; font-size: 17px; line-height: 1.6">记为送达，提交进度</div>
        </div>
        <svg width="26" height="14" viewBox="0 0 26 14" style="flex-shrink: 0; display: block"><path d="M0 7H24M17 2L24 7L17 12" fill="none" stroke="#1D4E9E" stroke-width="1.5" /></svg>
        <div style="width: 136px; height: 108px; flex-shrink: 0; box-sizing: border-box; padding: 10px 8px; border: 1.5px dashed var(--w-accent); background: var(--w-paper)">
          <div style="font-family: 'IBM Plex Mono', monospace; font-size: 16px; font-weight: 600; line-height: 1.6; color: var(--w-ink-muted)">05</div>
          <div style="margin-top: 4px; font-size: 17px; line-height: 1.6">发下一步按钮</div>
        </div>
      </div>
      <div style="padding-left: 162px">
        <svg width="460" height="16" viewBox="0 0 460 16" style="display: block"><path d="M1 0V16M459 0V16M1 8H459M9 3L1 8L9 13M451 3L459 8L451 13" fill="none" stroke="#1D4E9E" stroke-width="1.2" /></svg>
        <div style="width: 460px; margin-top: 2px; text-align: center; font-size: 16px; line-height: 1.6">Host 的投递检查点。03 被 Telegram 接受之前，进度不会提交</div>
      </div>
      <div style="display: flex; align-items: flex-end; justify-content: space-between; margin-right: -16px">
        <div style="padding-bottom: 16px; font-size: 16px; line-height: 1.625">虚线框：只有进度提交成功才执行</div>
        <div style="width: 400px; flex-shrink: 0; box-sizing: border-box; border-left: 2px solid var(--w-rule); border-top: 2px solid var(--w-rule); background: var(--w-paper); font-size: 16px; line-height: 1.6">
          <div style="display: flex; border-bottom: 1px solid var(--w-rule)">
            <div style="width: 80px; flex-shrink: 0; box-sizing: border-box; padding: 4px 8px; border-right: 1px solid var(--w-rule); font-family: 'IBM Plex Mono', monospace; color: var(--w-ink-muted)">Title</div>
            <div style="padding: 4px 8px">课程讲解的投递顺序</div>
          </div>
          <div style="display: flex">
            <div style="width: 80px; flex-shrink: 0; box-sizing: border-box; padding: 4px 8px; border-right: 1px solid var(--w-rule); font-family: 'IBM Plex Mono', monospace; color: var(--w-ink-muted)">Dwg</div>
            <div style="width: 130px; flex-shrink: 0; box-sizing: border-box; padding: 4px 8px; border-right: 1px solid var(--w-rule); font-family: 'IBM Plex Mono', monospace">PJ-LRN-02</div>
            <div style="width: 80px; flex-shrink: 0; box-sizing: border-box; padding: 4px 8px; border-right: 1px solid var(--w-rule); font-family: 'IBM Plex Mono', monospace; color: var(--w-ink-muted)">Scale</div>
            <div style="padding: 4px 8px; font-family: 'IBM Plex Mono', monospace">NTS</div>
          </div>
        </div>
      </div>
    </div>
  </section>
</div>`,
};
