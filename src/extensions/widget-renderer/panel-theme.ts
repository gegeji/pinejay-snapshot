import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PANEL_STYLESHEET = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'web',
  'src',
  'index.css',
);

const BLOCK_OPENERS = {
  light: "\n:root,\n[data-theme='light'] {",
  dark: "\n[data-theme='dark'] {",
} as const;

export type PanelTheme = keyof typeof BLOCK_OPENERS;

export function panelThemeDeclarations(css: string, theme: PanelTheme): Array<[string, string]> {
  const opener = BLOCK_OPENERS[theme];
  const start = css.indexOf(opener);
  if (start < 0) throw new Error(`panel stylesheet has no ${theme} theme block`);
  const bodyStart = start + opener.length;
  const end = css.indexOf('\n}', bodyStart);
  if (end < 0) throw new Error(`panel stylesheet ${theme} theme block is not closed`);
  const body = css.slice(bodyStart, end).replace(/\/\*[\s\S]*?\*\//g, '');
  const declarations: Array<[string, string]> = [];
  for (const match of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    const prefix = (text: string) => text.replace(/--([\w-]+)/g, '--panel-$1');
    declarations.push([prefix(match[1]!), prefix(match[2]!.trim().replace(/\s+/g, ' '))]);
  }
  if (declarations.length === 0) throw new Error(`panel stylesheet ${theme} theme block is empty`);
  return declarations;
}

export function buildPanelThemeCss(css: string): string {
  const block = (selector: string, theme: PanelTheme) =>
    `${selector} {\n${panelThemeDeclarations(css, theme)
      .map(([name, value]) => `  ${name}: ${value};`)
      .join('\n')}\n}`;
  return `${block(':root', 'light')}\n${block(":root[data-theme='dark']", 'dark')}\n`;
}

export const PANEL_THEME_CSS = buildPanelThemeCss(fs.readFileSync(PANEL_STYLESHEET, 'utf-8'));
