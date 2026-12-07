import { LEGACY_WIDGET_THEMES, WIDGET_THEME_STORAGE_KEY, WIDGET_THEMES } from './constants.js';
import type { WidgetStatus } from './db.js';
import { PANEL_THEME_CSS } from './panel-theme.js';

export interface GalleryItem {
  id: string;
  title: string | null;
  createdAt: number;
  status: WidgetStatus;
  createdByAgentGroup: string;
}
export interface GalleryPageInput {
  items: GalleryItem[];
  nextCursor: string | null;
  secret: string;
  agentGroupId?: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

const GALLERY_CSS = `
  /* Panel light and dark tokens (PANEL_THEME_CSS, inlined before this sheet).
     The gallery is a list page (no switcher); the bootstrap applies the
     viewer's stored widget theme, else prefers-color-scheme. Bare :root is
     light. */
  :root {
    --bg: var(--panel-bg-canvas); --fg: var(--panel-text); --muted: var(--panel-text-muted);
    --card: var(--panel-bg-surface); --border: var(--panel-border);
    --accent: var(--panel-accent); --accent-soft: var(--panel-accent-soft);
    --accent-soft-text: var(--panel-accent-text);
    --shadow: 0 1px 3px rgba(0,0,0,.08); color-scheme: light;
  }
  :root[data-theme="dark"] { --shadow: 0 1px 3px rgba(0,0,0,.5); color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg);
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  .wrap { max-width: 1200px; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
  header.page { display: flex; align-items: baseline; gap: .75rem; margin-bottom: 1.25rem; }
  header.page h1 { font-size: 1.4rem; font-weight: 650; margin: 0; }
  header.page .count { color: var(--muted); font-size: .9rem; }
  .grid { display: grid; gap: 1rem;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); }
  .card { display: flex; flex-direction: column; background: var(--card);
    border: 1px solid var(--border); border-radius: 10px; overflow: hidden;
    text-decoration: none; color: inherit; box-shadow: var(--shadow);
    transition: transform .12s ease, box-shadow .12s ease; }
  .card:hover { transform: translateY(-2px); box-shadow: 0 6px 18px rgba(0,0,0,.12); }
  .thumb { width: 100%; aspect-ratio: 16 / 10; object-fit: cover; object-position: top center;
    background: repeating-conic-gradient(#0001 0% 25%, transparent 0% 50%) 50% / 16px 16px;
    border-bottom: 1px solid var(--border); display: block; }
  .meta { padding: .7rem .8rem .8rem; display: flex; flex-direction: column; gap: .25rem; }
  .meta .title { font-weight: 600; font-size: .95rem; line-height: 1.3;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta .sub { color: var(--muted); font-size: .78rem;
    display: flex; align-items: center; column-gap: 1rem; row-gap: .25rem; flex-wrap: wrap; }
  .badge { font-size: .68rem; font-weight: 600; padding: .05rem .4rem; border-radius: 999px;
    background: var(--accent-soft); color: var(--accent-soft-text); }
  .empty { color: var(--muted); padding: 3rem 0; text-align: center; }
  .pager { margin-top: 1.5rem; text-align: center; }
  .pager a { display: inline-block; padding: .5rem 1.1rem; border: 1px solid var(--border);
    border-radius: 8px; color: inherit; text-decoration: none; background: var(--card); }
  .pager a:hover { border-color: var(--accent); }
`;

const GALLERY_THEME_BOOTSTRAP = `
    (function () {
      var THEMES = ${JSON.stringify(WIDGET_THEMES)};
      var LEGACY = ${JSON.stringify(LEGACY_WIDGET_THEMES)};
      var saved = null;
      try { saved = localStorage.getItem(${JSON.stringify(WIDGET_THEME_STORAGE_KEY)}); } catch (e) {}
      var theme = saved && THEMES.indexOf(saved) !== -1 ? saved
        : saved && Object.prototype.hasOwnProperty.call(LEGACY, saved) ? LEGACY[saved]
        : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', theme);
    })();
  `;

function buildPager(input: GalleryPageInput): string {
  if (input.nextCursor == null) return '';
  const params = new URLSearchParams();
  params.set('key', input.secret);
  if (input.agentGroupId) params.set('agentGroupId', input.agentGroupId);
  params.set('cursor', input.nextCursor);
  return `<div class="pager"><a href="/widgets?${params.toString()}">下一页</a></div>`;
}

function buildCard(item: GalleryItem): string {
  const title = escapeHtml(item.title || 'Widget');
  const group = escapeHtml(item.createdByAgentGroup);
  const badge = item.status === 'draft' ? '<span class="badge">streaming</span>' : '';
  return `<a class="card" href="/widget/${item.id}">
    <img class="thumb" loading="lazy" src="/api/widgets/${item.id}.png" alt="${title}">
    <div class="meta">
      <span class="title">${title}</span>
      <span class="sub"><span>${formatTs(item.createdAt)}</span><span>${group}</span>${badge}</span>
    </div>
  </a>`;
}

export function buildGalleryPage(input: GalleryPageInput): string {
  const cards = input.items.length
    ? `<div class="grid">${input.items.map(buildCard).join('\n')}</div>`
    : '<div class="empty">还没有可视化组件。Agent 生成 widget 后会出现在这里。</div>';
  const filterNote = input.agentGroupId ? `<span class="count">分组：${escapeHtml(input.agentGroupId)}</span>` : '';
  return `<!doctype html>
<html data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>历史可视化组件 — NanoClaw</title>
  <style>${PANEL_THEME_CSS}</style>
  <style>${GALLERY_CSS}</style>
  <script>${GALLERY_THEME_BOOTSTRAP}</script>
</head>
<body>
  <div class="wrap">
    <header class="page">
      <h1>历史可视化组件</h1>
      <span class="count">${input.items.length} 个${filterNote}</span>
    </header>
    ${cards}
    ${buildPager(input)}
  </div>
</body>
</html>`;
}

export function buildGalleryUnauthorizedPage(): string {
  return `<!doctype html>
<html data-theme="light">
<head><meta charset="utf-8"><title>401 — NanoClaw widgets</title>
<style>${PANEL_THEME_CSS}</style>
<style>body{margin:0;background:var(--panel-bg-canvas);color:var(--panel-text);font-family:system-ui,sans-serif;
  display:flex;min-height:100vh;align-items:center;justify-content:center}
  .box{max-width:30rem;padding:2rem;text-align:center}code{background:var(--panel-border);padding:.1rem .35rem;border-radius:4px}</style>
<script>${GALLERY_THEME_BOOTSTRAP}</script>
</head>
<body><div class="box">
  <h1>未授权访问</h1>
  <p>这个画廊需要 <code>DASHBOARD_SECRET</code>。请在链接后追加 <code>?key=&lt;DASHBOARD_SECRET&gt;</code>。</p>
</div></body></html>`;
}
