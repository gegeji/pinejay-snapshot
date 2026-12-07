import { clampChroma, converter, formatHex, parse, wcagContrast, type Color } from 'culori';

export const WIDGET_PALETTE_REQUIRED_ROLES = ['paper', 'ink', 'ink-muted', 'rule', 'accent'] as const;
export const WIDGET_PALETTE_OPTIONAL_ROLES = [
  'surface',
  'series-1',
  'series-2',
  'series-3',
  'series-4',
  'series-5',
  'series-6',
] as const;
const ALL_ROLES = new Set<string>([...WIDGET_PALETTE_REQUIRED_ROLES, ...WIDGET_PALETTE_OPTIONAL_ROLES]);

const TEXT_CONTRAST = 4.5;
const GRAPHIC_CONTRAST = 3;

type Mode = 'light' | 'dark';

interface RoleValue {
  light: Color;
  dark: Color;
  derived: boolean;
}

export interface WidgetPalette {
  roles: Map<string, RoleValue>;
  fixed: boolean;
}

const FIXED_PAPER = /\bdata-nanoclaw-paper\s*=\s*(["'])fixed\1/i;

export function declaresFixedPaper(html: string): boolean {
  return FIXED_PAPER.test(html);
}

interface RootRule {
  start: number;
  end: number;
  body: string;
}

const STYLE_BLOCK = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
const ROOT_RULE = /(^|[}\s;])(:root\s*\{)([^{}]*)\}/g;
const PALETTE_DECLARATION = /(^|;)\s*--w-([a-z0-9-]+)\s*:\s*([^;]*)/gi;

function rootRules(html: string): RootRule[] {
  const rules: RootRule[] = [];
  for (const block of html.matchAll(STYLE_BLOCK)) {
    const cssStart = block.index! + block[0].indexOf(block[1]!);
    for (const rule of block[1]!.matchAll(ROOT_RULE)) {
      const start = cssStart + rule.index! + rule[1]!.length;
      rules.push({ start, end: start + rule[2]!.length + rule[3]!.length + 1, body: rule[3]! });
    }
  }
  return rules;
}

export function stripPaletteDeclarations(css: string): string {
  return css.replace(ROOT_RULE, (_match, lead: string, open: string, body: string) => {
    return `${lead}${open}${body.replace(PALETTE_DECLARATION, '$1')}}`;
  });
}

function splitArguments(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts;
}

function parseOpaque(text: string, role: string): Color | string {
  const color = parse(text);
  if (!color) return `--w-${role} has a value that is not a CSS color: ${text}`;
  if (color.alpha !== undefined && color.alpha < 1)
    return `--w-${role} must be opaque; contrast is computed on solid colors`;
  return color;
}

const toOklch = converter('oklch');

export function deriveDarkColor(light: Color): Color {
  const lch = toOklch(light);
  const lightness = Math.min(0.96, Math.max(0.14, 0.97 - 0.8 * (lch.l ?? 0)));
  return clampChroma({ mode: 'oklch', l: lightness, c: (lch.c ?? 0) * 0.82, h: lch.h }, 'oklch');
}

type ParsedPalette = { palette: WidgetPalette | null } | { error: string };

export function parseWidgetPalette(html: string): ParsedPalette {
  const raw = new Map<string, string>();
  for (const rule of rootRules(html)) {
    for (const declaration of rule.body.matchAll(PALETTE_DECLARATION)) {
      const role = declaration[2]!.toLowerCase();
      if (!ALL_ROLES.has(role)) {
        return {
          error: `--w-${role} is not a palette role. Roles: ${[...ALL_ROLES].map((name) => `--w-${name}`).join(', ')}.`,
        };
      }
      if (raw.has(role)) return { error: `--w-${role} is declared more than once; declare each palette role once.` };
      raw.set(role, declaration[3]!.trim());
    }
  }
  const fixed = declaresFixedPaper(html);
  if (raw.size === 0) {
    return fixed
      ? { error: 'data-nanoclaw-paper="fixed" needs a palette: declare --w-paper and the other roles on :root.' }
      : { palette: null };
  }
  const missing = WIDGET_PALETTE_REQUIRED_ROLES.filter((role) => !raw.has(role));
  if (missing.length > 0) {
    return { error: `A widget palette must declare ${missing.map((role) => `--w-${role}`).join(', ')} on :root.` };
  }

  const roles = new Map<string, RoleValue>();
  const resolving = new Set<string>();
  const resolve = (role: string): RoleValue | string => {
    const known = roles.get(role);
    if (known) return known;
    if (resolving.has(role)) return `--w-${role} refers to itself through var()`;
    resolving.add(role);
    const text = raw.get(role)!;
    let value: RoleValue | string;
    const reference = /^var\(\s*--w-([a-z0-9-]+)\s*\)$/i.exec(text);
    const lightDark = /^light-dark\(([\s\S]*)\)$/i.exec(text);
    if (reference) {
      const target = reference[1]!.toLowerCase();
      value = raw.has(target) ? resolve(target) : `--w-${role} refers to undeclared --w-${target}`;
    } else if (lightDark && fixed) {
      value = `--w-${role}: fixed paper does not change with the theme, so give one color instead of light-dark()`;
    } else if (lightDark) {
      const args = splitArguments(lightDark[1]!);
      if (args.length !== 2) {
        value = `--w-${role}: light-dark() takes exactly a light and a dark color`;
      } else {
        const light = parseOpaque(args[0]!, role);
        const dark = parseOpaque(args[1]!, role);
        value = typeof light === 'string' ? light : typeof dark === 'string' ? dark : { light, dark, derived: false };
      }
    } else {
      const light = parseOpaque(text, role);
      value =
        typeof light === 'string'
          ? light
          : fixed
            ? { light, dark: light, derived: false }
            : { light, dark: deriveDarkColor(light), derived: true };
    }
    resolving.delete(role);
    if (typeof value !== 'string') roles.set(role, value);
    return value;
  };
  for (const role of raw.keys()) {
    const value = resolve(role);
    if (typeof value === 'string') return { error: value };
  }
  return { palette: { roles, fixed } };
}

function contrastPairs(palette: WidgetPalette): Array<[string, string, number]> {
  const pairs: Array<[string, string, number]> = [
    ['ink', 'paper', TEXT_CONTRAST],
    ['ink-muted', 'paper', TEXT_CONTRAST],
    ['rule', 'paper', GRAPHIC_CONTRAST],
    ['accent', 'paper', GRAPHIC_CONTRAST],
  ];
  if (palette.roles.has('surface')) {
    pairs.push(['ink', 'surface', TEXT_CONTRAST], ['ink-muted', 'surface', TEXT_CONTRAST]);
  }
  for (const role of WIDGET_PALETTE_OPTIONAL_ROLES) {
    if (role.startsWith('series-') && palette.roles.has(role)) pairs.push([role, 'paper', GRAPHIC_CONTRAST]);
  }
  return pairs;
}

export function findPaletteContrastViolation(palette: WidgetPalette): string | null {
  const modes: Mode[] = palette.fixed ? ['light'] : ['light', 'dark'];
  for (const mode of modes) {
    for (const [foreground, background, minimum] of contrastPairs(palette)) {
      const fg = palette.roles.get(foreground)![mode];
      const bg = palette.roles.get(background)![mode];
      const ratio = wcagContrast(fg, bg);
      if (ratio < minimum) {
        const derived = palette.roles.get(foreground)!.derived || palette.roles.get(background)!.derived;
        return (
          `Palette contrast too low ${palette.fixed ? 'on the fixed paper' : `in ${mode} mode`}: --w-${foreground} ${formatHex(fg)} on --w-${background} ` +
          `${formatHex(bg)} is ${ratio.toFixed(2)}:1, needs ${minimum}:1.` +
          (mode === 'dark' && derived
            ? ' The dark value was derived from a light-only declaration; give an explicit light-dark(light, dark) pair.'
            : '')
        );
      }
    }
  }
  return null;
}

export function normalizeWidgetPalette(html: string): string {
  const parsed = parseWidgetPalette(html);
  if ('error' in parsed || !parsed.palette) return html;
  const { roles } = parsed.palette;
  let out = '';
  let cursor = 0;
  for (const rule of rootRules(html)) {
    const body = rule.body.replace(PALETTE_DECLARATION, (match, lead: string, name: string, value: string) => {
      const role = roles.get(name.toLowerCase());
      const text = value.trim();
      if (!role?.derived || /^var\(/i.test(text)) return match;
      return `${lead}--w-${name}: light-dark(${text}, ${formatHex(role.dark)})`;
    });
    const ruleText = html.slice(rule.start, rule.end);
    out += html.slice(cursor, rule.start) + ruleText.replace(rule.body, body);
    cursor = rule.end;
  }
  return out + html.slice(cursor);
}
