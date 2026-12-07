import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import { THEME_CSS } from './inject.js';
import { buildPanelThemeCss, PANEL_STYLESHEET, PANEL_THEME_CSS, panelThemeDeclarations } from './panel-theme.js';

const panelCss = fs.readFileSync(PANEL_STYLESHEET, 'utf-8');
const widgetRoles = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets', 'theme.css'),
  'utf-8',
);

function ruleDeclarations(css: string, selector: string): Map<string, string> {
  const opener = `${selector} {`;
  const start = css.indexOf(opener);
  if (start < 0) throw new Error(`missing ${selector}`);
  const body = css.slice(start + opener.length, css.indexOf('}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]));
}

function resolver(theme: 'light' | 'dark'): (name: string) => string {
  const values = new Map([
    ...ruleDeclarations(THEME_CSS, ':root'),
    ...ruleDeclarations(widgetRoles, ':root'),
    ...(theme === 'dark' ? ruleDeclarations(THEME_CSS, ":root[data-theme='dark']") : []),
  ]);
  const resolve = (name: string): string => {
    const value = values.get(name);
    if (value == null) throw new Error(`${name} is not defined in the ${theme} shell`);
    return value.replace(/var\((--[\w-]+)\)/g, (_, inner: string) => resolve(inner));
  };
  return resolve;
}

function panelTokens(theme: 'light' | 'dark'): Map<string, string> {
  return ruleDeclarations(panelCss, theme === 'light' ? ":root,\n[data-theme='light']" : "\n[data-theme='dark']");
}

describe('widget theme tokens', () => {
  test('carry every panel light and dark token under a --panel- name with the same value', () => {
    for (const theme of ['light', 'dark'] as const) {
      const shell = new Map(panelThemeDeclarations(panelCss, theme));
      const panel = panelTokens(theme);
      expect(panel.size).toBeGreaterThan(40);
      for (const [name, value] of panel) {
        expect(shell.get(name.replace(/^--/, '--panel-'))).toBe(value.replace(/--([\w-]+)/g, '--panel-$1'));
      }
    }
    expect(PANEL_THEME_CSS).toBe(buildPanelThemeCss(panelCss));
    expect(THEME_CSS.startsWith(PANEL_THEME_CSS)).toBe(true);
  });

  test('map widget roles onto the panel surfaces, text and charts in both themes', () => {
    const expected: Record<string, [string, string]> = {
      '--background': ['--bg-canvas', '--bg-canvas'],
      '--foreground': ['--text', '--text'],
      '--card': ['--bg-surface', '--bg-surface'],
      '--muted': ['--border', '--border'],
      '--muted-foreground': ['--text-muted', '--text-muted'],
      '--border': ['--border-strong', '--border-strong'],
      '--primary': ['--accent-text', '--accent-text'],
      '--ring': ['--accent', '--accent'],
      '--destructive': ['--danger-text', '--danger-text'],
      '--chart-1': ['--chart-1', '--chart-1'],
      '--chart-5': ['--chart-5', '--chart-5'],
    };
    for (const theme of ['light', 'dark'] as const) {
      const resolve = resolver(theme);
      const panel = panelTokens(theme);
      for (const [role, [light, dark]] of Object.entries(expected)) {
        expect(resolve(role), `${role} in ${theme}`).toBe(panel.get(theme === 'light' ? light : dark));
      }
    }
  });

  test('keep the variable names published widgets use, each resolving to a plain color', () => {
    const published = [
      '--background',
      '--foreground',
      '--card',
      '--card-foreground',
      '--popover',
      '--popover-foreground',
      '--primary',
      '--primary-foreground',
      '--secondary',
      '--secondary-foreground',
      '--muted',
      '--muted-foreground',
      '--accent',
      '--accent-foreground',
      '--border',
      '--input',
      '--ring',
      '--destructive',
      '--destructive-foreground',
      ...[1, 2, 3, 4, 5].map((n) => `--chart-${n}`),
      ...['blue', 'teal', 'green', 'yellow', 'peach', 'red', 'pink', 'mauve', 'sky', 'gray'].flatMap((hue) => [
        `--ctp-${hue}`,
        `--ctp-${hue}-emphasis`,
      ]),
    ];
    for (const theme of ['light', 'dark'] as const) {
      const resolve = resolver(theme);
      for (const name of published) expect(resolve(name), `${name} in ${theme}`).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  test('switch color-scheme with the theme so palette light-dark() pairs follow it', () => {
    expect(widgetRoles).toMatch(/:root \{[^}]*color-scheme: light;/);
    expect(widgetRoles).toMatch(/:root\[data-theme='dark'\] \{\s*color-scheme: dark;/);
  });

  test('reject a panel stylesheet without both theme blocks', () => {
    expect(() => buildPanelThemeCss("\n:root,\n[data-theme='light'] {\n  --text: #000;\n}\n")).toThrow(/dark/);
  });
});
