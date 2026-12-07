export const WIDGET_VISUAL_CONTRACT_VERSION = '1' as const;

export const WIDGET_ARTIFACT_KINDS = [
  'infographic',
  'chart',
  'map',
  'mockup',
  'interactive',
  'art',
  'diagram',
] as const;

export const WIDGET_STYLE_BY_KIND = {
  infographic: 'editorial-specimen',
  chart: 'data-chart',
  map: 'geographic-map',
  mockup: 'interface-mockup',
  interactive: 'interactive-control',
  art: 'visual-art',
  diagram: 'semantic-diagram',
} as const satisfies Record<(typeof WIDGET_ARTIFACT_KINDS)[number], string>;

export type WidgetArtifactKind = keyof typeof WIDGET_STYLE_BY_KIND;

export const DIRECTED_INFOGRAPHIC_STYLE = 'directed' as const;

export interface WidgetVisualContractSummary {
  contractVersion: string | null;
  kind: string | null;
  style: string | null;
  topLevelElementCount: number;
  dominantVisualCount: number;
  inspectionLensCount: number;
  circularInspectionLensCount: number;
  annotationCount: number;
  invalidRoleMarkerCount: number;
  largeRoundedSvgPanelCount: number;
  nonCircularBorderRadiusCount: number;
  cardClassCount: number;
  rasterImageCount: number;
  generatedTextStyleCount: number;
  hasCanvas: boolean;
  explicitAlmaMarker: boolean;
}

function count(value: string, pattern: RegExp): number {
  return Array.from(value.matchAll(pattern)).length;
}

function attr(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'));
  return match?.[2]?.trim() || null;
}

function numericAttr(tag: string, name: string): number | null {
  const raw = attr(tag, name);
  if (raw == null || !/^-?\d+(?:\.\d+)?$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function largeRoundedSvgPanelCount(html: string): number {
  let result = 0;
  for (const match of html.matchAll(/<rect\b[^>]*>/gi)) {
    const tag = match[0];
    if (
      (numericAttr(tag, 'rx') ?? 0) >= 8 &&
      (numericAttr(tag, 'width') ?? 0) >= 120 &&
      (numericAttr(tag, 'height') ?? 0) >= 60
    ) {
      result += 1;
    }
  }
  return result;
}

function nonCircularBorderRadiusCount(html: string): number {
  let result = 0;
  for (const match of html.matchAll(/border-radius\s*:\s*([^;"']+)/gi)) {
    const value = match[1]?.trim().toLowerCase() ?? '';
    if (value && value !== '0' && value !== '0px' && !value.includes('50%')) result += 1;
  }
  return result;
}

function cardClassCount(html: string): number {
  let result = 0;
  for (const match of html.matchAll(/\bclass\s*=\s*(["'])(.*?)\1/gi)) {
    if ((match[2] ?? '').split(/\s+/).some((token) => /^(?:card|panel|tile)(?:[-_]|$)/i.test(token))) result += 1;
  }
  return result;
}

function circularInspectionLensCount(html: string): number {
  let result = 0;
  for (const match of html.matchAll(
    /<([a-z][\w:-]*)\b[^>]*\bdata-nanoclaw-role\s*=\s*(["'])inspection-lens\2[^>]*>/gi,
  )) {
    const tagName = match[1]?.toLowerCase();
    const tag = match[0];
    if (tagName === 'circle' || /border-radius\s*:\s*50%/i.test(tag)) result += 1;
  }
  return result;
}

export function wrapWidgetContractHtml(
  html: string,
  kind: WidgetArtifactKind,
  options: { directed?: boolean } = {},
): string {
  const style = kind === 'infographic' && options.directed ? DIRECTED_INFOGRAPHIC_STYLE : WIDGET_STYLE_BY_KIND[kind];
  return `<div data-nanoclaw-contract="${WIDGET_VISUAL_CONTRACT_VERSION}" data-nanoclaw-kind="${kind}" data-nanoclaw-style="${style}" style="display:contents">${html}</div>`;
}

export function summarizeWidgetContractHtml(html: string): WidgetVisualContractSummary {
  const root = html.match(/^\s*<div\b[^>]*>/i)?.[0] ?? '';
  return {
    contractVersion: attr(root, 'data-nanoclaw-contract'),
    kind: attr(root, 'data-nanoclaw-kind'),
    style: attr(root, 'data-nanoclaw-style'),
    topLevelElementCount: root ? 1 : 0,
    dominantVisualCount: count(html, /\bdata-nanoclaw-role\s*=\s*(["'])dominant-visual\1/gi),
    inspectionLensCount: count(html, /\bdata-nanoclaw-role\s*=\s*(["'])inspection-lens\1/gi),
    circularInspectionLensCount: circularInspectionLensCount(html),
    annotationCount: count(html, /\bdata-nanoclaw-role\s*=\s*(["'])annotation\1/gi),
    invalidRoleMarkerCount: 0,
    largeRoundedSvgPanelCount: largeRoundedSvgPanelCount(html),
    nonCircularBorderRadiusCount: nonCircularBorderRadiusCount(html),
    cardClassCount: cardClassCount(html),
    rasterImageCount: count(html, /<(?:img|image)\b/gi),
    generatedTextStyleCount: count(html, /(?:^|[;{])\s*(?:content|background-image)\s*:/gi),
    hasCanvas: /<canvas\b/i.test(html),
    explicitAlmaMarker: /\bdata-nanoclaw-style\s*=\s*(["'])alma-container\1/i.test(html),
  };
}

export function isWidgetVisualContractSummary(value: unknown): value is WidgetVisualContractSummary {
  if (!value || typeof value !== 'object') return false;
  const contract = value as Partial<WidgetVisualContractSummary>;
  return (
    (contract.contractVersion === null || typeof contract.contractVersion === 'string') &&
    (contract.kind === null || typeof contract.kind === 'string') &&
    (contract.style === null || typeof contract.style === 'string') &&
    typeof contract.topLevelElementCount === 'number' &&
    typeof contract.dominantVisualCount === 'number' &&
    typeof contract.inspectionLensCount === 'number' &&
    typeof contract.circularInspectionLensCount === 'number' &&
    typeof contract.annotationCount === 'number' &&
    typeof contract.invalidRoleMarkerCount === 'number' &&
    typeof contract.largeRoundedSvgPanelCount === 'number' &&
    typeof contract.nonCircularBorderRadiusCount === 'number' &&
    typeof contract.cardClassCount === 'number' &&
    typeof contract.rasterImageCount === 'number' &&
    typeof contract.generatedTextStyleCount === 'number' &&
    typeof contract.hasCanvas === 'boolean' &&
    typeof contract.explicitAlmaMarker === 'boolean'
  );
}
