import {
  findWidgetFontByFamily,
  findWidgetFontById,
  WIDGET_FONT_ASSET_PREFIX,
  WIDGET_FONT_STYLESHEET,
  type WidgetFont,
} from './font-library.js';
import {
  declaresFixedPaper,
  findPaletteContrastViolation,
  parseWidgetPalette,
  stripPaletteDeclarations,
} from './palette.js';

const LITERAL_COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|light-dark)\s*\(/i;
const CSS_OR_SVG_COLOR_ATTRIBUTE =
  /(?:^|[;{])\s*(?:background(?:-color)?|color|border(?:-[\w-]+)?|outline(?:-color)?|box-shadow|text-shadow|fill|stroke)\s*:[^;}]*(?:\b(?:white|black|red|blue|green|yellow|orange|purple|gray|grey)\b)/i;
const SVG_COLOR_ATTRIBUTE =
  /\b(?:fill|stroke|color)\s*=\s*["'][^"']*(?:#[0-9a-f]{3,8}\b|\b(?:white|black|red|blue|green|yellow|orange|purple|gray|grey)\b)[^"']*["']/i;
const FIXED_HTML_RAMP_CLASS =
  /\bc-(?:blue|teal|emerald|amber|orange|red|pink|violet|slate|green|coral|purple|gray)-[1-7]00\b/i;
const SYSTEM_STACK_WEIGHTS = new Set([400, 600]);
const GENERIC_FAMILIES = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'inherit']);
const FONT_LINK = /<link\b[^>]*\bhref\s*=\s*(["'])([^"']*)\1[^>]*>/gi;

const COLOR_GUIDANCE =
  'Use theme tokens (var(--background), var(--card), var(--muted), var(--foreground), var(--border), var(--primary), var(--chart-1) through var(--chart-5), or a c-* ramp class), or declare a palette in a <style> rule on :root (--w-paper, --w-ink, --w-ink-muted, --w-rule, --w-accent, optional --w-surface and --w-series-1..6, each as light-dark(light, dark) or a light value) and reference var(--w-*). Literal colors are allowed only in that :root palette declaration.';

function styleSources(html: string): string[] {
  const sources: string[] = [];
  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) sources.push(match[1]!);
  for (const match of html.matchAll(/\bstyle\s*=\s*(["'])([\s\S]*?)\1/gi)) sources.push(match[2]!);
  return sources;
}

function declarationBlocks(css: string): string[] {
  const bodies = [...css.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1]!);
  return bodies.length > 0 ? bodies : [css];
}

function declarationValues(block: string, property: string): string[] {
  const pattern = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, 'gi');
  return [...block.matchAll(pattern)].map((match) => match[1]!.trim());
}

function shorthandFamilies(value: string): string | null {
  return /(?:^|\s)[\d.]+(?:px|em|rem|%|pt)(?:\s*\/\s*\S+)?\s+(.+)$/i.exec(value)?.[1] ?? null;
}

function shorthandWeight(value: string): string | null {
  return /^(?:(?:italic|oblique|normal|small-caps)\s+)*(\d{3}|bold|bolder|lighter)\b/i.exec(value)?.[1] ?? null;
}

function linkedFonts(html: string): { fonts: Map<string, WidgetFont> } | { error: string } {
  const fonts = new Map<string, WidgetFont>();
  for (const match of html.matchAll(FONT_LINK)) {
    const href = match[2]!;
    if (!href.startsWith(WIDGET_FONT_ASSET_PREFIX)) continue;
    if (
      !/\brel\s*=\s*(["'])stylesheet\1/i.test(match[0]) ||
      /\sdisabled(?:\s|=|>|\/)/i.test(match[0]) ||
      (/\bmedia\s*=/i.test(match[0]) && !/\bmedia\s*=\s*(["'])all\1/i.test(match[0]))
    ) {
      return { error: 'Library font links must be enabled rel="stylesheet" links without a media condition.' };
    }
    const [id, version, file] = href.slice(WIDGET_FONT_ASSET_PREFIX.length).split('/');
    const font = id ? findWidgetFontById(id) : undefined;
    if (!font || !version || !/^[0-9][0-9a-z.-]*$/.test(version) || file !== WIDGET_FONT_STYLESHEET) {
      return {
        error: `Font link ${href} is not in the font library. Link a stylesheet as ${WIDGET_FONT_ASSET_PREFIX}<id>/<version>/${WIDGET_FONT_STYLESHEET} with an id and version from the widget-author font table.`,
      };
    }
    fonts.set(font.family.toLowerCase(), font);
  }
  return { fonts };
}

function familyFonts(list: string, linked: Map<string, WidgetFont>): WidgetFont[] | string {
  const fonts: WidgetFont[] = [];
  for (const raw of list.split(',')) {
    const item = raw.trim();
    if (/^var\(--font-(?:sans|mono)\)$/i.test(item) || GENERIC_FAMILIES.has(item.toLowerCase())) continue;
    const name = item.replace(/^(["'])(.*)\1$/, '$2');
    const font = findWidgetFontByFamily(name);
    if (!font) {
      return `Font family ${item} is not available. Use var(--font-sans), var(--font-mono), or a family from the widget-author font table with its stylesheet linked.`;
    }
    if (!linked.has(font.family.toLowerCase())) {
      return `Font family ${font.family} is used but its stylesheet is not linked. Add <link rel="stylesheet" href="${WIDGET_FONT_ASSET_PREFIX}${font.id}/${font.version}/${WIDGET_FONT_STYLESHEET}">.`;
    }
    fonts.push(font);
  }
  return fonts;
}

function weightsOf(font: WidgetFont): Set<number> {
  return new Set(font.faces.map((face) => face.weight));
}

function findTypographyViolation(css: string, linked: Map<string, WidgetFont>): string | null {
  for (const block of declarationBlocks(css)) {
    const families: string[] = declarationValues(block, 'font-family');
    const weights: string[] = declarationValues(block, 'font-weight');
    for (const shorthand of declarationValues(block, 'font')) {
      const list = shorthandFamilies(shorthand);
      if (list) families.push(list);
      const weight = shorthandWeight(shorthand);
      if (weight) weights.push(weight);
    }
    const blockFonts: WidgetFont[] = [];
    for (const list of families) {
      const fonts = familyFonts(list, linked);
      if (typeof fonts === 'string') return fonts;
      blockFonts.push(...fonts);
    }
    for (const raw of weights) {
      const weight = Number(raw);
      if (!Number.isInteger(weight)) {
        return `font-weight ${raw} is ambiguous; use a numeric weight the font really has (400 or 600 for the system stack).`;
      }
      if (blockFonts.length > 0) {
        const missing = blockFonts.find((font) => !weightsOf(font).has(weight));
        if (missing) {
          return `${missing.family} has no ${weight} weight; available: ${[...weightsOf(missing)].join(', ')}.`;
        }
      } else if (
        !SYSTEM_STACK_WEIGHTS.has(weight) &&
        (families.length > 0 || ![...linked.values()].some((font) => weightsOf(font).has(weight)))
      ) {
        return 'Widget HTML must use the host binary CJK weight contract: 400/W3 for regular text and 600/W6 for bold text. Other weights are allowed only on library fonts that have them.';
      }
    }
  }
  return null;
}

export function findWidgetThemeViolation(html: string, options: { styleSet?: boolean } = {}): string | null {
  const palette = parseWidgetPalette(html);
  if ('error' in palette) return palette.error;
  if (palette.palette) {
    const contrast = findPaletteContrastViolation(palette.palette);
    if (contrast) return contrast;
  }
  const linked = linkedFonts(html);
  if ('error' in linked) return linked.error;

  const literalsChecked = options.styleSet === true;
  for (const source of styleSources(html)) {
    const css = stripPaletteDeclarations(source);
    if (!literalsChecked && (LITERAL_COLOR.test(css) || CSS_OR_SVG_COLOR_ATTRIBUTE.test(css))) {
      return `Widget HTML must not use literal colors outside the palette. ${COLOR_GUIDANCE}`;
    }
    const typography = findTypographyViolation(css, linked.fonts);
    if (typography) return typography;
  }
  if (!literalsChecked && SVG_COLOR_ATTRIBUTE.test(html)) {
    return `Widget SVG must not use literal fill/stroke colors. ${COLOR_GUIDANCE}`;
  }
  if (FIXED_HTML_RAMP_CLASS.test(html)) {
    return 'Widget HTML must not use fixed c-*-100 through c-*-700 swatches. Use theme tokens such as var(--card), var(--muted), or var(--chart-1) through var(--chart-5), or a palette role var(--w-*).';
  }
  return null;
}

export function findFixedPaperViolation(html: string, hasStyleSet: boolean): string | null {
  if (!declaresFixedPaper(html) || hasStyleSet) return null;
  return 'data-nanoclaw-paper="fixed" is allowed only on a widget made to a drawn style set. Remove it and declare a light-dark() palette.';
}
