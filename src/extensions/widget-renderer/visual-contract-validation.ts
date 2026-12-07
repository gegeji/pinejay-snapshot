import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';

export const WIDGET_VISUAL_CONTRACT_VERSION = '1' as const;

export const WIDGET_STYLE_BY_KIND = {
  infographic: 'editorial-specimen',
  chart: 'data-chart',
  map: 'geographic-map',
  mockup: 'interface-mockup',
  interactive: 'interactive-control',
  art: 'visual-art',
  diagram: 'semantic-diagram',
} as const;

export type WidgetArtifactKind = keyof typeof WIDGET_STYLE_BY_KIND;

export const STYLE_REQUIRED_KINDS: readonly WidgetArtifactKind[] = ['infographic', 'diagram', 'art', 'interactive'];

export const DIRECTED_INFOGRAPHIC_STYLE = 'directed' as const;

export interface WidgetVisualContractAnalysis {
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

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];
type DocumentFragment = DefaultTreeAdapterMap['documentFragment'];

interface CssLength {
  value: number;
  unit: '' | 'px' | '%';
}

function isElement(node: Node): node is Element {
  return 'tagName' in node;
}

function isTextNode(node: Node): node is DefaultTreeAdapterMap['textNode'] {
  return node.nodeName === '#text';
}

function attribute(element: Element, name: string): string | null {
  return element.attrs.find((item) => item.name.toLowerCase() === name.toLowerCase())?.value.trim() || null;
}

function hasAttribute(element: Element, name: string): boolean {
  return element.attrs.some((item) => item.name.toLowerCase() === name.toLowerCase());
}

function declaration(style: string | null, property: string): string | null {
  if (!style) return null;
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = style.match(new RegExp(`(?:^|;)\\s*${escaped}\\s*:\\s*([^;]+)`, 'i'));
  return match?.[1]?.trim() || null;
}

function parseCssLength(raw: string | null): CssLength | null {
  if (!raw) return null;
  const match = raw.trim().match(/^(-?\d+(?:\.\d+)?)\s*(px|%)?$/i);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return { value, unit: (match[2]?.toLowerCase() as CssLength['unit'] | undefined) ?? '' };
}

function textContent(node: Node): string {
  if (isTextNode(node)) return node.value;
  if (!('childNodes' in node)) return '';
  return node.childNodes.map(textContent).join(' ');
}

function isHidden(element: Element, classDeclarations: Map<string, Map<string, string>>): boolean {
  if (hasAttribute(element, 'hidden') || attribute(element, 'aria-hidden') === 'true') return true;
  return (
    computedProperty(element, 'display', classDeclarations)?.toLowerCase() === 'none' ||
    computedProperty(element, 'visibility', classDeclarations)?.toLowerCase() === 'hidden' ||
    computedProperty(element, 'opacity', classDeclarations) === '0'
  );
}

function isInertTag(element: Element): boolean {
  return ['script', 'style', 'template', 'noscript'].includes(element.tagName.toLowerCase());
}

function hasDescendantTag(element: Element, names: Set<string>): boolean {
  const stack = [...element.childNodes];
  while (stack.length) {
    const node = stack.pop()!;
    if (isElement(node) && names.has(node.tagName.toLowerCase())) return true;
    if ('childNodes' in node) stack.push(...node.childNodes);
  }
  return false;
}

function hasMeaningfulContent(element: Element): boolean {
  if (textContent(element).replace(/\s+/g, ' ').trim().length > 0) return true;
  return hasDescendantTag(element, new Set(['path', 'rect', 'circle', 'line', 'polyline', 'polygon', 'use']));
}

function collectClassDeclarations(fragment: DocumentFragment): Map<string, Map<string, string>> {
  const result = new Map<string, Map<string, string>>();
  const stack: Node[] = [...fragment.childNodes];
  while (stack.length) {
    const node = stack.pop()!;
    if (isElement(node) && node.tagName.toLowerCase() === 'style') {
      const css = textContent(node);
      for (const rule of css.matchAll(/\.([a-z_-][\w-]*)\s*\{([^}]*)\}/gi)) {
        const declarations = new Map<string, string>();
        for (const item of (rule[2] ?? '').split(';')) {
          const separator = item.indexOf(':');
          if (separator <= 0) continue;
          declarations.set(item.slice(0, separator).trim().toLowerCase(), item.slice(separator + 1).trim());
        }
        const existing = result.get(rule[1]!);
        if (existing) {
          for (const [property, value] of declarations) existing.set(property, value);
        } else {
          result.set(rule[1]!, declarations);
        }
      }
    }
    if ('childNodes' in node) stack.push(...node.childNodes);
  }
  return result;
}

function computedProperty(
  element: Element,
  property: string,
  classDeclarations: Map<string, Map<string, string>>,
): string | null {
  const inline = declaration(attribute(element, 'style'), property);
  if (inline) return inline;
  for (const className of (attribute(element, 'class') ?? '').split(/\s+/)) {
    const value = classDeclarations.get(className)?.get(property.toLowerCase());
    if (value) return value;
  }
  return attribute(element, property);
}

function isLargeLength(length: CssLength | null, absoluteThreshold: number, percentageThreshold: number): boolean {
  if (!length) return false;
  return length.unit === '%' ? length.value >= percentageThreshold : length.value >= absoluteThreshold;
}

function isCircularLens(element: Element, classDeclarations: Map<string, Map<string, string>>): boolean {
  if (element.tagName.toLowerCase() === 'circle' || hasDescendantTag(element, new Set(['circle']))) return true;
  return computedProperty(element, 'border-radius', classDeclarations)?.replace(/\s+/g, '') === '50%';
}

function isNonCircularRounded(element: Element, classDeclarations: Map<string, Map<string, string>>): boolean {
  const raw = computedProperty(element, 'border-radius', classDeclarations)?.trim().toLowerCase();
  if (!raw || raw === '0' || raw === '0px' || raw.includes('50%')) return false;
  const length = parseCssLength(raw.split(/\s+/)[0] ?? null);
  return !!length && length.value > 0;
}

function meaningfulTopLevelElements(fragment: DocumentFragment): Element[] {
  return fragment.childNodes.filter(isElement);
}

export function analyzeWidgetVisualContract(html: string): WidgetVisualContractAnalysis {
  const fragment = parseFragment(html) as DocumentFragment;
  const topLevelElements = meaningfulTopLevelElements(fragment);
  const hasTopLevelText = fragment.childNodes.some((node) => isTextNode(node) && node.value.trim().length > 0);
  const root = topLevelElements.length === 1 && !hasTopLevelText ? topLevelElements[0]! : null;
  const classDeclarations = collectClassDeclarations(fragment);
  const analysis: WidgetVisualContractAnalysis = {
    contractVersion: root ? attribute(root, 'data-nanoclaw-contract') : null,
    kind: root ? attribute(root, 'data-nanoclaw-kind') : null,
    style: root ? attribute(root, 'data-nanoclaw-style') : null,
    topLevelElementCount: topLevelElements.length + (hasTopLevelText ? 1 : 0),
    dominantVisualCount: 0,
    inspectionLensCount: 0,
    circularInspectionLensCount: 0,
    annotationCount: 0,
    invalidRoleMarkerCount: 0,
    largeRoundedSvgPanelCount: 0,
    nonCircularBorderRadiusCount: 0,
    cardClassCount: 0,
    rasterImageCount: 0,
    generatedTextStyleCount: 0,
    hasCanvas: false,
    explicitAlmaMarker: false,
  };

  const stack: Array<{ node: Node; hidden: boolean }> = fragment.childNodes.map((node) => ({ node, hidden: false }));
  while (stack.length) {
    const { node, hidden: parentHidden } = stack.pop()!;
    if (!isElement(node)) {
      if ('childNodes' in node) stack.push(...node.childNodes.map((child) => ({ node: child, hidden: parentHidden })));
      continue;
    }
    const hidden = parentHidden || isHidden(node, classDeclarations) || isInertTag(node);
    const style = attribute(node, 'data-nanoclaw-style');
    if (style === 'alma-container') analysis.explicitAlmaMarker = true;
    const role = attribute(node, 'data-nanoclaw-role');
    if (role) {
      const meaningful = !hidden && hasMeaningfulContent(node);
      if (!meaningful) {
        analysis.invalidRoleMarkerCount += 1;
      } else if (role === 'dominant-visual') {
        analysis.dominantVisualCount += 1;
      } else if (role === 'inspection-lens') {
        analysis.inspectionLensCount += 1;
        if (isCircularLens(node, classDeclarations)) analysis.circularInspectionLensCount += 1;
      } else if (role === 'annotation') {
        analysis.annotationCount += 1;
      }
    }
    if (!hidden) {
      const tagName = node.tagName.toLowerCase();
      if (tagName === 'canvas') analysis.hasCanvas = true;
      if (tagName === 'img' || tagName === 'image') analysis.rasterImageCount += 1;
      if (isNonCircularRounded(node, classDeclarations)) analysis.nonCircularBorderRadiusCount += 1;
      const classNames = (attribute(node, 'class') ?? '').split(/\s+/);
      if (classNames.some((name) => /^(?:card|panel|tile)(?:[-_]|$)/i.test(name))) analysis.cardClassCount += 1;
      const generatedText = computedProperty(node, 'content', classDeclarations);
      const backgroundImage = computedProperty(node, 'background-image', classDeclarations);
      if (
        (generatedText && generatedText !== 'none' && generatedText !== 'normal') ||
        backgroundImage?.includes('url(')
      ) {
        analysis.generatedTextStyleCount += 1;
      }
      if (tagName === 'rect') {
        const rx = parseCssLength(computedProperty(node, 'rx', classDeclarations));
        const width = parseCssLength(computedProperty(node, 'width', classDeclarations));
        const height = parseCssLength(computedProperty(node, 'height', classDeclarations));
        if (rx && rx.value >= 8 && isLargeLength(width, 120, 20) && isLargeLength(height, 60, 15)) {
          analysis.largeRoundedSvgPanelCount += 1;
        }
      }
    }
    stack.push(...node.childNodes.map((child) => ({ node: child, hidden })));
  }
  return analysis;
}

function isWidgetArtifactKind(value: string | null): value is WidgetArtifactKind {
  return value != null && Object.prototype.hasOwnProperty.call(WIDGET_STYLE_BY_KIND, value);
}

export function widgetArtifactKindOf(html: string): WidgetArtifactKind | null {
  const kind = analyzeWidgetVisualContract(html).kind;
  return isWidgetArtifactKind(kind) ? kind : null;
}

export function findWidgetVisualContractViolation(
  html: string,
  expectedKind?: WidgetArtifactKind,
  options: { hasStyleSet?: boolean } = {},
): string | null {
  const analysis = analyzeWidgetVisualContract(html);
  if (analysis.explicitAlmaMarker) {
    return 'The alma-container visual grammar is frozen historical reference only and cannot be written, revised, reviewed, or published.';
  }
  if (analysis.topLevelElementCount !== 1) {
    return 'Agent-authored widget HTML must contain exactly one outer contract wrapper and no sibling payload.';
  }
  if (analysis.contractVersion !== WIDGET_VISUAL_CONTRACT_VERSION) {
    return `Agent-authored widget HTML must use data-nanoclaw-contract="${WIDGET_VISUAL_CONTRACT_VERSION}" on its outer wrapper.`;
  }
  if (!isWidgetArtifactKind(analysis.kind)) {
    return `Agent-authored widget HTML must declare data-nanoclaw-kind as one of: ${Object.keys(WIDGET_STYLE_BY_KIND).join(', ')}.`;
  }
  if (expectedKind && analysis.kind !== expectedKind) {
    return `Widget artifact kind cannot change from ${expectedKind} to ${analysis.kind}.`;
  }
  const expectedStyle = WIDGET_STYLE_BY_KIND[analysis.kind];
  const directed = analysis.kind === 'infographic' && analysis.style === DIRECTED_INFOGRAPHIC_STYLE;
  if (directed && !options.hasStyleSet) {
    return `data-nanoclaw-style="${DIRECTED_INFOGRAPHIC_STYLE}" needs a style set: call choose_widget_direction and create the widget with its directionId, or use "${expectedStyle}".`;
  }
  if (analysis.style !== expectedStyle && !directed) {
    return `Widget kind ${analysis.kind} must use data-nanoclaw-style="${expectedStyle}"; received ${analysis.style ?? 'no style declaration'}.`;
  }
  if (analysis.kind !== 'infographic') return null;

  if (directed) {
    if (analysis.largeRoundedSvgPanelCount >= 3) {
      return 'Infographics cannot use three or more large rounded SVG panels; that is the frozen card grammar.';
    }
    if (analysis.nonCircularBorderRadiusCount >= 3 || analysis.cardClassCount >= 3) {
      return 'Infographics cannot recreate a repeated card grid with rounded HTML containers.';
    }
    if (analysis.hasCanvas || analysis.rasterImageCount > 0 || analysis.generatedTextStyleCount > 0) {
      return 'Infographic copy must remain selectable HTML or SVG text; canvas, raster images, background images, and generated CSS text are not accepted.';
    }
    return null;
  }

  if (analysis.invalidRoleMarkerCount > 0) {
    return 'Editorial-specimen role markers must be visible, non-empty descendants of the single contract wrapper.';
  }
  if (analysis.dominantVisualCount !== 1) {
    return 'Editorial-specimen infographics must mark exactly one visible, non-empty data-nanoclaw-role="dominant-visual".';
  }
  if (analysis.inspectionLensCount < 2 || analysis.inspectionLensCount > 4) {
    return 'Editorial-specimen infographics must contain two to four visible, non-empty data-nanoclaw-role="inspection-lens" details.';
  }
  if (analysis.circularInspectionLensCount !== analysis.inspectionLensCount) {
    return 'Every editorial-specimen inspection lens must be visibly circular using a circle element or border-radius: 50%.';
  }
  if (analysis.annotationCount < 2) {
    return 'Editorial-specimen infographics must contain at least two visible, non-empty data-nanoclaw-role="annotation" elements.';
  }
  if (analysis.largeRoundedSvgPanelCount >= 3) {
    return 'Editorial-specimen infographics cannot use three or more large rounded SVG panels; use one dominant artifact with direct annotations.';
  }
  if (analysis.nonCircularBorderRadiusCount >= 3 || analysis.cardClassCount >= 3) {
    return 'Editorial-specimen infographics cannot recreate a repeated card grid with rounded HTML containers.';
  }
  if (analysis.hasCanvas || analysis.rasterImageCount > 0 || analysis.generatedTextStyleCount > 0) {
    return 'Editorial-specimen infographic copy must remain selectable HTML or SVG text; canvas, raster images, background images, and generated CSS text are not accepted.';
  }
  return null;
}
