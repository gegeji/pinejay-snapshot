import { findWidgetFontById, WIDGET_FONT_ASSET_PREFIX, WIDGET_FONT_STYLESHEET } from '../font-library.js';
import {
  CATEGORY_STYLE_SETS,
  effectiveColors,
  findVariant,
  STYLE_CATEGORY_LABELS,
  styleSet,
  styleSetLabel,
  type StyleChoice,
} from './catalog.js';
import { ISOTYPE_ICONS } from './isotype-icons.js';
import type { StyleSet } from './types.js';

export function rootPaletteCss(set: StyleSet, variantId: string | null): string {
  const roles = effectiveColors(set, variantId).filter((color) => color.role);
  return `:root { ${roles.map((color) => `--w-${color.role}: ${color.hex};`).join(' ')} }`;
}

export function fontLinks(set: StyleSet): string[] {
  return set.fonts.flatMap((font) => {
    const library = findWidgetFontById(font.id);
    return library
      ? [
          `<link rel="stylesheet" href="${WIDGET_FONT_ASSET_PREFIX}${library.id}/${library.version}/${WIDGET_FONT_STYLESHEET}" />`,
        ]
      : [];
  });
}

export function variantSample(set: StyleSet, variantId: string | null): string {
  const base = effectiveColors(set, set.variable?.options?.[0]?.id ?? null);
  const target = effectiveColors(set, variantId);
  let html = set.sample;
  for (const color of target) {
    const before = base.find((entry) =>
      color.role ? entry.role === color.role : entry.role === null && entry.name === color.name,
    );
    if (!before || before.hex.toUpperCase() === color.hex.toUpperCase()) continue;
    if (color.role) {
      html = html.replace(new RegExp(`(--w-${color.role}\\s*:\\s*)${before.hex}`, 'gi'), `$1${color.hex}`);
    } else {
      html = html.replace(new RegExp(before.hex, 'gi'), color.hex);
    }
  }
  return html;
}

export function describeChoice(choice: StyleChoice): { set: string; variant: string | null; categoryNote: string } {
  const set = styleSet(choice.styleSetId);
  const suited = CATEGORY_STYLE_SETS[choice.category];
  const category = STYLE_CATEGORY_LABELS[choice.category];
  return {
    set: styleSetLabel(set),
    variant: findVariant(set, choice.variantId)?.label ?? null,
    categoryNote:
      choice.category === 'artwork-plate'
        ? '美术课讲作品的图版固定用这一套。'
        : suited.length === 1
          ? `内容类别是${category}，这一类只有 ${set.number} 适用。`
          : `内容类别是${category}，从适用的 ${suited.length} 套里抽中。`,
  };
}

export function styleSetForAuthor(choice: StyleChoice, sampleUrl: string) {
  const set = styleSet(choice.styleSetId);
  const variant = findVariant(set, choice.variantId);
  return {
    id: set.id,
    label: styleSetLabel(set),
    source: set.source,
    conditions: set.conditions.map((condition, index) => `${index + 1}. ${condition}`),
    colors: effectiveColors(set, choice.variantId).map((color) => ({
      hex: color.hex,
      name: color.name,
      use: color.use,
      role: color.role,
    })),
    rootPalette: rootPaletteCss(set, choice.variantId),
    maxChromatic: set.maxChromatic,
    fonts: set.fonts,
    fontLinks: fontLinks(set),
    typeScale: set.typeScale,
    minFontPx: set.minFontPx,
    minLineHeight: set.minLineHeight,
    suitedFor: set.suitedFor,
    notSuitedFor: set.notSuitedFor,
    format: set.format,
    icons: set.icons,
    ...(set.icons === 'isotype'
      ? {
          iconLibrary: ISOTYPE_ICONS.map((icon) => ({
            name: icon.name,
            label: icon.label,
            use: `<use href="#iso-${icon.name}"/>`,
          })),
        }
      : {}),
    variable: set.variable
      ? { label: set.variable.label, drawn: variant ? { id: variant.id, label: variant.label } : null }
      : null,
    sampleHtml: variantSample(set, choice.variantId),
    sampleUrl,
  };
}
