import fs from 'node:fs';
import path from 'node:path';

import { ISOTYPE_ICONS } from './style-sets/isotype-icons.js';
import { fileURLToPath } from 'node:url';

import { buildCspMeta } from './csp.js';
import type { WidgetTheme } from './constants.js';
import { PANEL_THEME_CSS } from './panel-theme.js';
import { getWidgetJavascriptAsset, MATHJAX_ASSET_PATH, MORPHDOM_ASSET_PATH } from './widget-assets.js';

export interface WidgetShellOptions {
  mapboxPublicToken?: string;
  capabilityHtml?: string;
  snapSystemFontWeights?: boolean;
  isotypeSprite?: boolean;
}

const ASSETS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets');
export const THEME_CSS = `${PANEL_THEME_CSS}${fs.readFileSync(path.join(ASSETS_DIR, 'theme.css'), 'utf-8')}`;
const FORM_CSS = fs.readFileSync(path.join(ASSETS_DIR, 'form.css'), 'utf-8');
const COLOR_RAMPS_CSS = fs.readFileSync(path.join(ASSETS_DIR, 'color-ramps.css'), 'utf-8');
const BRIDGE_JS = fs.readFileSync(path.join(ASSETS_DIR, 'bridge.js'), 'utf-8');
const MORPHDOM_JS = getWidgetJavascriptAsset(MORPHDOM_ASSET_PATH)!
  .toString('utf-8')
  .replace(/<\/script/gi, '<\\/script');

const ISOTYPE_SPRITE = `<svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true">${ISOTYPE_ICONS.map(
  (icon) => `<symbol id="iso-${icon.name}" viewBox="0 0 48 48">${icon.body}</symbol>`,
).join('')}</svg>`;

const LEGACY_MATHJAX_URL = 'https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/tex-svg.js';

export function sanitizeUserHtml(html: string): string {
  let out = html
    .replace(/<!doctype[^>]*>/gi, '')
    .replace(/<\/?html\b[^>]*>/gi, '')
    .replace(/<\/?head\b[^>]*>/gi, '')
    .replace(/<\/?body\b[^>]*>/gi, '');

  out = out.replaceAll(LEGACY_MATHJAX_URL, MATHJAX_ASSET_PATH);

  out = out.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (match, css: string) => {
    const rewritten = css.replace(/(^|[},])(\s*)body\b/g, '$1$2#content');
    return match.replace(css, rewritten);
  });

  return out;
}

export function injectWidgetShell(userHtml: string, theme: WidgetTheme, options: WidgetShellOptions = {}): string {
  const sanitized = sanitizeUserHtml(userHtml);
  const capabilityHtml = options.capabilityHtml == null ? sanitized : sanitizeUserHtml(options.capabilityHtml);
  const mapboxRequested = /\bdata-nanoclaw-mapbox(?:\s|=|>)/i.test(capabilityHtml);
  const csp = buildCspMeta({ mapbox: mapboxRequested });
  const mapboxToken =
    mapboxRequested && options.mapboxPublicToken?.startsWith('pk.') ? options.mapboxPublicToken : null;
  const mapboxBootstrap = `<script>window.nanoclawMapboxToken=${JSON.stringify(mapboxToken).replace(/</g, '\\u003c')};window.nanoclawSnapFontWeights=${options.snapSystemFontWeights === true};</script>`;
  const shellCss = `html, body { width: 100%; }
#content { display: block; width: 100%; box-sizing: border-box; }
[data-nanoclaw-agent-pending="true"] { opacity: 0.55; cursor: not-allowed !important; }`;
  return `<!doctype html>
<html lang="zh-CN" data-theme="${theme}">
<head>
  <meta charset="utf-8">
  ${csp}
  <style>${THEME_CSS}</style>
  <style>${FORM_CSS}</style>
  <style>${COLOR_RAMPS_CSS}</style>
  <style>${shellCss}</style>
  ${mapboxBootstrap}
  <script data-nanoclaw-runtime="morphdom">${MORPHDOM_JS}</script>
</head>
<body>
  ${options.isotypeSprite || /#iso-/.test(capabilityHtml) ? ISOTYPE_SPRITE : ''}
  <div id="content">${sanitized}</div>
  <script>${BRIDGE_JS}</script>
</body>
</html>`;
}
