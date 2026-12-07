import { converter, formatHex, parse } from 'culori';

import { findWidgetFontByFamily, findWidgetFontById, WIDGET_FONT_ASSET_PREFIX } from '../font-library.js';
import { declaresFixedPaper, findPaletteContrastViolation, parseWidgetPalette } from '../palette.js';
import { effectiveColors, styleSetLabel, type StyleChoice, styleSet } from './catalog.js';
import { ISOTYPE_ICONS } from './isotype-icons.js';
import type { StyleSet } from './types.js';

export const STYLE_CHECK_KEYS = [
  'palette',
  'contrast',
  'fonts',
  'fixedPaper',
  'paper',
  'colorValues',
  'typeSize',
  'icons',
] as const;
export type StyleCheckKey = (typeof STYLE_CHECK_KEYS)[number];

export const STYLE_CHECK_LABELS: Record<StyleCheckKey, string> = {
  palette: '色板',
  contrast: '对比度',
  fonts: '字体',
  fixedPaper: '固定纸面',
  paper: '底色',
  colorValues: '色值',
  typeSize: '字号行高',
  icons: '图标来源',
};

export interface StyleCheckResult {
  key: StyleCheckKey;
  passed: boolean;
  detail: string;
}

export const WIDGET_FRAME_WIDTH = 900;
export const MAX_ISOTYPE_ICON_KINDS = 3;
const CHROMA_THRESHOLD = 0.035;
const HEADING_FONT_PX = 24;
const SHELL_LINE_HEIGHT = 1.6;

const toOklch = converter('oklch');
const ISOTYPE_NAMES = new Set(ISOTYPE_ICONS.map((icon) => icon.name));

export interface StyleCaptureSize {
  width: number;
  height: number;
}

function styleSources(html: string): string[] {
  const sources: string[] = [];
  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) sources.push(match[1]!);
  for (const match of html.matchAll(/\bstyle\s*=\s*(["'])([\s\S]*?)\1/gi)) sources.push(match[2]!);
  return sources;
}

function withoutPaletteDeclarations(css: string): string {
  return css.replace(
    /(:root\s*\{)([^{}]*)\}/g,
    (_m, open: string, body: string) => `${open}${body.replace(/(^|;)\s*--w-[a-z0-9-]+\s*:[^;]*/gi, '$1')}}`,
  );
}

const NAMED_COLORS =
  /\b(white|black|red|blue|green|yellow|orange|purple|gray|grey|silver|navy|maroon|teal|olive|pink|brown|gold)\b/gi;
const FUNCTION_COLOR = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\([^)]*\)/gi;
const HEX_COLOR = /#[0-9a-f]{3,8}\b/gi;
const COLOR_PROPERTY =
  /(?:^|[;{\s])(?:background(?:-color)?|color|border(?:-[\w-]+)?|outline(?:-color)?|fill|stroke|stop-color|text-decoration-color|column-rule(?:-color)?|caret-color|accent-color)\s*:\s*([^;}]*)/gi;
const SVG_COLOR_ATTRIBUTE = /\b(?:fill|stroke|color|stop-color|flood-color)\s*=\s*(["'])([^"']*)\1/gi;

function normalize(raw: string): string | null {
  const color = parse(raw.trim());
  if (!color) return null;
  return formatHex(color).toUpperCase();
}

export function literalColors(html: string): Array<{ raw: string; hex: string | null }> {
  const found: Array<{ raw: string; hex: string | null }> = [];
  const take = (text: string) => {
    for (const pattern of [HEX_COLOR, FUNCTION_COLOR]) {
      for (const match of text.matchAll(pattern)) found.push({ raw: match[0], hex: normalize(match[0]) });
    }
  };
  for (const source of styleSources(html)) {
    const css = withoutPaletteDeclarations(source);
    take(css);
    for (const declaration of css.matchAll(COLOR_PROPERTY)) {
      for (const match of declaration[1]!.matchAll(NAMED_COLORS))
        found.push({ raw: match[0], hex: normalize(match[0]) });
    }
  }
  for (const attribute of html.matchAll(SVG_COLOR_ATTRIBUTE)) {
    const value = attribute[2]!;
    take(value);
    for (const match of value.matchAll(NAMED_COLORS)) found.push({ raw: match[0], hex: normalize(match[0]) });
  }
  return found;
}

function isChromatic(hex: string): boolean {
  return (toOklch(parse(hex)!).c ?? 0) > CHROMA_THRESHOLD;
}

const SAME_HUE_DEGREES = 25;

function hueGroups(hexes: string[]): string[][] {
  const groups: Array<{ hue: number; members: string[] }> = [];
  for (const hex of hexes) {
    const hue = toOklch(parse(hex)!).h ?? 0;
    const group = groups.find((entry) => {
      const delta = Math.abs(entry.hue - hue) % 360;
      return Math.min(delta, 360 - delta) < SAME_HUE_DEGREES;
    });
    if (group) group.members.push(hex);
    else groups.push({ hue, members: [hex] });
  }
  return groups.map((group) => group.members);
}

function referencedRoles(html: string): Set<string> {
  const roles = new Set<string>();
  const body =
    styleSources(html).map(withoutPaletteDeclarations).join('\n') + html.replace(/<style\b[\s\S]*?<\/style>/gi, '');
  for (const match of body.matchAll(/var\(\s*--w-([a-z0-9-]+)/gi)) roles.add(match[1]!.toLowerCase());
  return roles;
}

function listHex(colors: Iterable<string>): string {
  return [...colors].join('、');
}

interface PaletteFacts {
  declared: Map<string, string>;
  fixed: boolean;
  error: string | null;
}

function paletteFacts(html: string): PaletteFacts {
  const parsed = parseWidgetPalette(html);
  if ('error' in parsed) return { declared: new Map(), fixed: false, error: parsed.error };
  const declared = new Map<string, string>();
  for (const [role, value] of parsed.palette?.roles ?? []) declared.set(role, formatHex(value.light).toUpperCase());
  return { declared, fixed: !!parsed.palette?.fixed, error: parsed.palette ? null : 'no :root palette is declared' };
}

function checkPalette(
  set: StyleSet,
  html: string,
  facts: PaletteFacts,
  allowed: Map<string, string>,
): StyleCheckResult {
  const used = new Set<string>();
  for (const role of referencedRoles(html)) {
    const hex = facts.declared.get(role);
    if (hex) used.add(hex);
  }
  for (const color of literalColors(html)) if (color.hex) used.add(color.hex);
  const chromatic = [...used].filter(isChromatic);
  const hues = hueGroups(chromatic);
  const extraRoles = [...facts.declared.keys()].filter((role) => !set.colors.some((color) => color.role === role));
  if (extraRoles.length > 0) {
    return {
      key: 'palette',
      passed: false,
      detail: `声明了规格没有的色板角色 ${extraRoles.map((role) => `--w-${role}`).join('、')}，只声明规格列出的角色。`,
    };
  }
  if (hues.length > set.maxChromatic) {
    return {
      key: 'palette',
      passed: false,
      detail: `用了 ${hues.length} 种有彩色（${hues.map((group) => listHex(group)).join('；')}），${styleSetLabel(set)} 一张图至多 ${set.maxChromatic} 种。`,
    };
  }
  const names = hues.map((group) => allowed.get(group[0]!) ?? group[0]!);
  return {
    key: 'palette',
    passed: true,
    detail:
      hues.length === 0
        ? `只用 ${styleSetLabel(set)} 的黑白灰，没有有彩色。`
        : `只用 ${styleSetLabel(set)} 的规格色，有彩色 ${hues.length} 种：${names.join('、')}。`,
  };
}

function checkContrast(html: string, facts: PaletteFacts): StyleCheckResult {
  const parsed = parseWidgetPalette(html);
  if ('error' in parsed || !parsed.palette) {
    return {
      key: 'contrast',
      passed: false,
      detail: `色板读不出来：${'error' in parsed ? parsed.error : facts.error}`,
    };
  }
  const violation = findPaletteContrastViolation(parsed.palette);
  if (violation) return { key: 'contrast', passed: false, detail: violation };
  const paper = facts.declared.get('paper');
  return {
    key: 'contrast',
    passed: true,
    detail: `文字至少 4.5:1、线条和重点色至少 3:1，在 ${paper} 纸面上都达标。`,
  };
}

function fontIdsUsed(html: string): { ids: Set<string>; unknown: string[] } {
  const ids = new Set<string>();
  const unknown: string[] = [];
  for (const match of html.matchAll(/<link\b[^>]*\bhref\s*=\s*(["'])([^"']*)\1/gi)) {
    const href = match[2]!;
    if (!href.startsWith(WIDGET_FONT_ASSET_PREFIX)) continue;
    const id = href.slice(WIDGET_FONT_ASSET_PREFIX.length).split('/')[0]!;
    if (findWidgetFontById(id)) ids.add(id);
    else unknown.push(id);
  }
  for (const source of styleSources(html)) {
    for (const match of source.matchAll(/font-family\s*:\s*([^;}]+)/gi)) {
      for (const raw of match[1]!.split(',')) {
        const name = raw.trim().replace(/^(["'])(.*)\1$/, '$2');
        if (/^var\(--font-sans\)$/i.test(name)) ids.add('system-sans');
        else if (/^var\(--font-mono\)$/i.test(name)) ids.add('system-mono');
        else if (/^(serif|sans-serif|monospace|inherit|cursive)$/i.test(name)) continue;
        else {
          const font = findWidgetFontByFamily(name);
          if (font) ids.add(font.id);
          else unknown.push(name);
        }
      }
    }
  }
  for (const match of html.matchAll(/\bfont-family\s*=\s*(["'])([^"']*)\1/gi)) {
    for (const raw of match[2]!.split(',')) {
      const name = raw.trim().replace(/^(["'])(.*)\1$/, '$2');
      if (/^(serif|sans-serif|monospace)$/i.test(name)) continue;
      const font = findWidgetFontByFamily(name);
      if (font) ids.add(font.id);
      else unknown.push(name);
    }
  }
  return { ids, unknown };
}

function checkFonts(set: StyleSet, html: string): StyleCheckResult {
  const allowed = new Set(set.fonts.map((font) => font.id));
  const { ids, unknown } = fontIdsUsed(html);
  const outside = [...ids].filter((id) => !allowed.has(id));
  if (unknown.length > 0 || outside.length > 0) {
    return {
      key: 'fonts',
      passed: false,
      detail: `用了规格以外的字体 ${[...unknown, ...outside].join('、')}；${styleSetLabel(set)} 只用 ${set.fonts.map((font) => font.id).join('、')}。`,
    };
  }
  return {
    key: 'fonts',
    passed: true,
    detail: `只用规格列出的字体（${[...ids].join('、') || '无库字体'}），没有混入其他字体。`,
  };
}

function checkFixedPaper(
  set: StyleSet,
  html: string,
  facts: PaletteFacts,
  capture?: StyleCaptureSize,
): StyleCheckResult {
  if (!declaresFixedPaper(html) || !facts.fixed) {
    return {
      key: 'fixedPaper',
      passed: false,
      detail: '没有声明固定纸面：外层容器加 data-nanoclaw-paper="fixed"，色板写单一色值。',
    };
  }
  if (/\boverflow(?:-[xy])?\s*:\s*(?:auto|scroll)/i.test(styleSources(html).join(';'))) {
    return { key: 'fixedPaper', passed: false, detail: '画面里有滚动区域，内容要全部放在纸面内。' };
  }
  if (!capture) {
    return { key: 'fixedPaper', passed: true, detail: '声明了固定纸面，没有滚动区域。' };
  }
  if (capture.width > WIDGET_FRAME_WIDTH + 1) {
    return {
      key: 'fixedPaper',
      passed: false,
      detail: `画面宽 ${Math.round(capture.width)}px，超出 ${WIDGET_FRAME_WIDTH}px 的纸面，内容横向溢出。`,
    };
  }
  if (set.format.orientation === 'portrait' && set.format.aspect) {
    const ratio = capture.height / capture.width;
    const [low, high] = set.format.aspect;
    if (ratio < low || ratio > high) {
      return {
        key: 'fixedPaper',
        passed: false,
        detail: `画面高宽比 ${ratio.toFixed(2)}，${styleSetLabel(set)} 是竖版，要在 ${low} 到 ${high} 之间。`,
      };
    }
  }
  return { key: 'fixedPaper', passed: true, detail: `画面在 ${WIDGET_FRAME_WIDTH}px 纸面内，没有超出或滚动。` };
}

function checkPaper(html: string, facts: PaletteFacts, paperHex: string): StyleCheckResult {
  const declared = facts.declared.get('paper');
  if (declared !== paperHex) {
    return {
      key: 'paper',
      passed: false,
      detail: `底色是 ${declared ?? '未声明'}，规格规定 ${paperHex}。`,
    };
  }
  if (/gradient\s*\(/i.test(styleSources(html).join(';')) || /<(?:linear|radial)Gradient\b/i.test(html)) {
    return { key: 'paper', passed: false, detail: '画面里有渐变，底色和色块都用规格的平涂色。' };
  }
  return { key: 'paper', passed: true, detail: `底色取规定值 ${paperHex}，没有渐变。` };
}

function checkColorValues(
  set: StyleSet,
  html: string,
  facts: PaletteFacts,
  allowed: Map<string, string>,
  roleColors: Map<string, string>,
): StyleCheckResult {
  const wrongRoles = [...facts.declared].filter(([role, hex]) => roleColors.get(role) !== hex);
  if (wrongRoles.length > 0) {
    return {
      key: 'colorValues',
      passed: false,
      detail:
        wrongRoles
          .map(([role, hex]) => `--w-${role} 是 ${hex}，规格是 ${roleColors.get(role) ?? '（没有这个角色）'}`)
          .join('；') + '。',
    };
  }
  const outside = new Set<string>();
  for (const color of literalColors(html)) {
    if (!color.hex) outside.add(color.raw);
    else if (!allowed.has(color.hex)) outside.add(color.hex);
  }
  if (outside.size > 0) {
    return {
      key: 'colorValues',
      passed: false,
      detail: `${listHex(outside)} 不在 ${styleSetLabel(set)} 的色值表里，换成规格色值，不用近似色。`,
    };
  }
  return { key: 'colorValues', passed: true, detail: '所有颜色都是规格色值，没有近似色。' };
}

function fontSizePx(raw: string): number | null {
  const match = /^\s*(-?\d+(?:\.\d+)?)\s*(px|rem)?\s*$/i.exec(raw);
  if (!match) return null;
  const value = Number(match[1]);
  return match[2]?.toLowerCase() === 'rem' ? value * 16 : value;
}

function checkTypeSize(set: StyleSet, html: string): StyleCheckResult {
  const small = new Set<number>();
  const loose: string[] = [];
  let bodyDeclared = false;
  const blocks = styleSources(html).flatMap((css) => {
    const bodies = [...css.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1]!);
    return bodies.length > 0 ? bodies : [css];
  });
  for (const block of blocks) {
    let size: number | null = null;
    for (const match of block.matchAll(/(?:^|;)\s*font-size\s*:\s*([^;]+)/gi)) {
      const px = fontSizePx(match[1]!);
      if (px !== null) {
        size = px;
        if (px < set.minFontPx) small.add(px);
      }
    }
    for (const match of block.matchAll(/(?:^|;)\s*line-height\s*:\s*([^;]+)/gi)) {
      const raw = match[1]!.trim();
      if (size !== null && size >= HEADING_FONT_PX) continue;
      const unitless = /^(\d+(?:\.\d+)?)$/.exec(raw);
      const px = /^(\d+(?:\.\d+)?)px$/i.exec(raw);
      const percent = /^(\d+(?:\.\d+)?)%$/.exec(raw);
      const ratio = unitless
        ? Number(unitless[1])
        : percent
          ? Number(percent[1]) / 100
          : px && size
            ? Number(px[1]) / size
            : null;
      if (ratio === null) continue;
      if (ratio + 1e-6 < set.minLineHeight) loose.push(raw);
      else bodyDeclared = true;
    }
  }
  for (const match of html.matchAll(/\bfont-size\s*=\s*(["'])([^"']*)\1/gi)) {
    const px = fontSizePx(match[2]!);
    if (px !== null && px < set.minFontPx) small.add(px);
  }
  if (small.size > 0) {
    return {
      key: 'typeSize',
      passed: false,
      detail: `有 ${[...small].sort((a, b) => a - b).join('、')}px 的字，低于下限 ${set.minFontPx}px。`,
    };
  }
  if (loose.length > 0) {
    return {
      key: 'typeSize',
      passed: false,
      detail: `正文行高 ${loose.join('、')} 低于字号的 ${set.minLineHeight} 倍。`,
    };
  }
  if (!bodyDeclared && set.minLineHeight > SHELL_LINE_HEIGHT) {
    return {
      key: 'typeSize',
      passed: false,
      detail: `正文没有声明行高，${styleSetLabel(set)} 要求至少字号的 ${set.minLineHeight} 倍。`,
    };
  }
  return {
    key: 'typeSize',
    passed: true,
    detail: `字号都不小于 ${set.minFontPx}px，正文行高不低于字号的 ${set.minLineHeight} 倍。`,
  };
}

function checkIcons(set: StyleSet, html: string): StyleCheckResult {
  const external: string[] = [];
  for (const match of html.matchAll(/<(?:img|image|source|video|object|embed|iframe)\b[^>]*>/gi))
    external.push(match[0].slice(0, 40));
  for (const match of styleSources(html)
    .join(';')
    .matchAll(/url\(\s*(["']?)([^)"']+)\1\s*\)/gi)) {
    if (!match[2]!.startsWith('#')) external.push(`url(${match[2]})`);
  }
  if (/@import\b/i.test(styleSources(html).join(';'))) external.push('@import');
  const uses = [...html.matchAll(/<use\b[^>]*\b(?:href|xlink:href)\s*=\s*(["'])([^"']*)\1/gi)].map(
    (match) => match[2]!,
  );
  const isotypeUses = uses.filter((href) => href.startsWith('#iso-')).map((href) => href.slice('#iso-'.length));
  if (set.id === 'artwork') {
    const nonImages = external.filter((item) => !/^<img\b/i.test(item));
    if (nonImages.length > 0 || isotypeUses.length > 0) {
      return { key: 'icons', passed: false, detail: '作品图版只放馆方原图，不用其他外部资源和图标。' };
    }
    return { key: 'icons', passed: true, detail: '只有馆方原图，没有图标和其他外部资源。' };
  }
  if (external.length > 0) {
    return {
      key: 'icons',
      passed: false,
      detail: `用了外部资源（${external.slice(0, 2).join('，')}），图上只用自己画的图形${set.icons === 'isotype' ? '和图标库' : ''}。`,
    };
  }
  if (set.icons !== 'isotype') {
    if (isotypeUses.length > 0) {
      return { key: 'icons', passed: false, detail: `${styleSetLabel(set)} 不用图标库的图标。` };
    }
    return { key: 'icons', passed: true, detail: '画面没有用图标，没有外部来源。' };
  }
  const unknown = isotypeUses.filter((name) => !ISOTYPE_NAMES.has(name));
  const otherUses = uses.filter((href) => !href.startsWith('#iso-'));
  if (unknown.length > 0 || otherUses.length > 0) {
    return {
      key: 'icons',
      passed: false,
      detail: `${[...unknown.map((name) => `#iso-${name}`), ...otherUses].join('、')} 不在图标库里；缺的图标写进制作依据，不现场画。`,
    };
  }
  if (/<(?:path|polygon|polyline)\b/i.test(html)) {
    return { key: 'icons', passed: false, detail: '画面里有自画的路径图形；图标只从图标库取，不现场画。' };
  }
  const kinds = new Set(isotypeUses);
  if (kinds.size === 0) {
    return { key: 'icons', passed: false, detail: '图标计数要用图标库的图标表示数量。' };
  }
  if (kinds.size > MAX_ISOTYPE_ICON_KINDS) {
    return {
      key: 'icons',
      passed: false,
      detail: `用了 ${kinds.size} 种图标，一张图至多 ${MAX_ISOTYPE_ICON_KINDS} 种。`,
    };
  }
  return { key: 'icons', passed: true, detail: `只用图标库的 ${[...kinds].join('、')}，没有外部来源。` };
}

export function runStyleChecks(choice: StyleChoice, html: string, capture?: StyleCaptureSize): StyleCheckResult[] {
  const set = styleSet(choice.styleSetId);
  const colors = effectiveColors(set, choice.variantId);
  const allowed = new Map(colors.map((color) => [color.hex.toUpperCase(), color.name]));
  const roleColors = new Map(
    colors.filter((color) => color.role).map((color) => [color.role as string, color.hex.toUpperCase()]),
  );
  const facts = paletteFacts(html);
  const paperHex = roleColors.get('paper') ?? '';
  return [
    checkPalette(set, html, facts, allowed),
    checkContrast(html, facts),
    checkFonts(set, html),
    checkFixedPaper(set, html, facts, capture),
    checkPaper(html, facts, paperHex),
    checkColorValues(set, html, facts, allowed, roleColors),
    checkTypeSize(set, html),
    checkIcons(set, html),
  ];
}

export function findStyleColorViolation(choice: StyleChoice, html: string): string | null {
  const set = styleSet(choice.styleSetId);
  const colors = effectiveColors(set, choice.variantId);
  const allowed = new Map(colors.map((color) => [color.hex.toUpperCase(), color.name]));
  const roleColors = new Map(
    colors.filter((color) => color.role).map((color) => [color.role as string, color.hex.toUpperCase()]),
  );
  const result = checkColorValues(set, html, paletteFacts(html), allowed, roleColors);
  return result.passed ? null : `${STYLE_CHECK_LABELS.colorValues}：${result.detail}`;
}

export function failedChecks(results: readonly StyleCheckResult[]): StyleCheckResult[] {
  return results.filter((result) => !result.passed);
}

export function describeFailedChecks(results: readonly StyleCheckResult[]): string {
  return failedChecks(results)
    .map((result) => `${STYLE_CHECK_LABELS[result.key]}：${result.detail}`)
    .join(' ');
}
