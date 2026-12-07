import type { WikiCitationSummary, WikiEditSegment, WikiParagraphView } from '../../hooks/useWiki';

export const MARKER_ATTR = 'data-cite-id';
const LABEL_ATTR = 'data-label';

export function paragraphSegments(paragraph: WikiParagraphView): WikiEditSegment[] {
  const segments: WikiEditSegment[] = [];
  for (const segment of paragraph.segments) {
    if ('text' in segment) segments.push({ t: segment.text });
    else if (segment.citation) segments.push({ c: segment.citation.id });
  }
  return segments;
}

export function paragraphCitations(paragraph: WikiParagraphView): WikiCitationSummary[] {
  return paragraph.segments.flatMap((segment) => ('citation' in segment && segment.citation ? [segment.citation] : []));
}

export function tidySegments(segments: readonly WikiEditSegment[]): WikiEditSegment[] {
  const out: WikiEditSegment[] = [];
  for (const segment of segments) {
    if ('t' in segment) {
      const text = segment.t.replace(/[\r\n\t]+/g, ' ');
      if (!text) continue;
      const last = out[out.length - 1];
      if (last && 't' in last) out[out.length - 1] = { t: last.t + text };
      else out.push({ t: text });
    } else out.push(segment);
  }
  return out;
}

export function plainText(
  segments: readonly WikiEditSegment[],
  numberOf: (citationId: string) => number | null,
): string {
  return segments.map((segment) => ('t' in segment ? segment.t : `[${numberOf(segment.c) ?? '?'}]`)).join('');
}

export function segmentsFromPlain(
  text: string,
  sources: {
    readonly paragraph: readonly WikiCitationSummary[];
    readonly added: readonly WikiCitationSummary[];
    readonly page: readonly WikiCitationSummary[];
  },
): WikiEditSegment[] {
  const queues = new Map<number, WikiCitationSummary[]>();
  for (const citation of sources.paragraph) {
    const queue = queues.get(citation.number) ?? [];
    queue.push(citation);
    queues.set(citation.number, queue);
  }
  const lastUsed = new Map<number, string>();
  const pick = (n: number): string | null => {
    const queue = queues.get(n);
    if (queue && queue.length > 0) {
      const id = queue.shift()!.id;
      lastUsed.set(n, id);
      return id;
    }
    const added = [...sources.added].reverse().find((citation) => citation.number === n);
    if (added) return added.id;
    if (lastUsed.has(n)) return lastUsed.get(n)!;
    return sources.page.find((citation) => citation.number === n)?.id ?? null;
  };
  const segments: WikiEditSegment[] = [];
  let rest = 0;
  for (const match of text.matchAll(/\[(\d{1,4})\]/g)) {
    const id = pick(Number(match[1]));
    if (!id) continue;
    segments.push({ t: text.slice(rest, match.index) }, { c: id });
    rest = match.index! + match[0].length;
  }
  segments.push({ t: text.slice(rest) });
  return tidySegments(segments);
}

export function isMarker(node: Node | null | undefined): node is HTMLElement {
  return !!node && node.nodeType === Node.ELEMENT_NODE && (node as Element).hasAttribute(MARKER_ATTR);
}

export function markerElement(
  doc: Document,
  citationId: string,
  number: string,
  kind: string,
  label: string,
): HTMLElement {
  const marker = doc.createElement('span');
  marker.setAttribute(MARKER_ATTR, citationId);
  marker.setAttribute(LABEL_ATTR, `${number} ${kind}`);
  marker.setAttribute('contenteditable', 'false');
  marker.setAttribute('draggable', 'true');
  marker.setAttribute('role', 'img');
  marker.setAttribute('aria-label', label);
  marker.className =
    'mx-[2px] inline-flex h-[22px] cursor-grab select-none items-center gap-[4px] rounded-[4px] px-[6px] align-[1px] text-[12px] leading-[18px] text-link bg-[color-mix(in_srgb,var(--link)_9%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--link)_40%,transparent)]';
  const strong = doc.createElement('b');
  strong.className = 'font-semibold';
  strong.textContent = number;
  marker.append(strong, doc.createTextNode(` ${kind}`));
  return marker;
}

export function fillEditor(
  root: HTMLElement,
  segments: readonly WikiEditSegment[],
  marker: (citationId: string) => HTMLElement | null,
): void {
  root.replaceChildren();
  for (const segment of segments) {
    if ('t' in segment) root.append(root.ownerDocument.createTextNode(segment.t));
    else {
      const element = marker(segment.c);
      if (element) root.append(element);
    }
  }
}

const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

export function serializeEditor(root: HTMLElement): WikiEditSegment[] {
  const segments: WikiEditSegment[] = [];
  const walk = (node: Node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        segments.push({ t: child.textContent ?? '' });
      } else if (isMarker(child)) {
        segments.push({ c: child.getAttribute(MARKER_ATTR)! });
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = (child as Element).tagName;
        if (tag === 'BR') segments.push({ t: ' ' });
        else {
          if (BLOCK_TAGS.has(tag) && segments.length > 0) segments.push({ t: ' ' });
          walk(child);
        }
      }
    }
  };
  walk(root);
  return tidySegments(segments);
}

export function normalizeMarkers(root: HTMLElement): Text | null {
  let moved: Text | null = null;
  for (const marker of [...root.querySelectorAll<HTMLElement>(`[${MARKER_ATTR}]`)]) {
    const outer = marker.parentElement?.closest(`[${MARKER_ATTR}]`);
    if (outer && root.contains(outer)) {
      outer.after(marker);
    }
    const label = marker.getAttribute(LABEL_ATTR) ?? '';
    const shown = marker.textContent ?? '';
    if (shown === label) continue;
    const at = shown.indexOf(label);
    const extra = at >= 0 ? shown.slice(0, at) + shown.slice(at + label.length) : shown;
    const [number, ...kind] = label.split(' ');
    const fresh = markerElement(
      root.ownerDocument,
      marker.getAttribute(MARKER_ATTR)!,
      number ?? '',
      kind.join(' '),
      marker.getAttribute('aria-label') ?? '',
    );
    marker.replaceWith(fresh);
    if (extra) {
      const text = root.ownerDocument.createTextNode(extra);
      fresh.after(text);
      moved = text;
    } else moved ??= root.ownerDocument.createTextNode('');
  }
  return moved;
}

export function nodeBesideCaret(root: HTMLElement, range: Range, side: 'before' | 'after'): Node | null {
  let container: Node = range.startContainer;
  let offset = range.startOffset;
  if (container.nodeType === Node.TEXT_NODE) {
    const length = container.textContent?.length ?? 0;
    if (side === 'before' && offset > 0) return null;
    if (side === 'after' && offset < length) return null;
    offset = Array.prototype.indexOf.call(container.parentNode!.childNodes, container) + (side === 'after' ? 1 : 0);
    container = container.parentNode!;
  }
  if (!root.contains(container)) return null;
  let node: Node | null =
    side === 'before' ? (container.childNodes[offset - 1] ?? null) : (container.childNodes[offset] ?? null);
  while (node && node.nodeType === Node.TEXT_NODE && !node.textContent) {
    node = side === 'before' ? node.previousSibling : node.nextSibling;
  }
  return node;
}

export function richEditingSupported(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  const probe = document.createElement('div');
  return (
    'isContentEditable' in probe &&
    typeof window.getSelection === 'function' &&
    typeof document.createRange === 'function' &&
    typeof window.InputEvent === 'function'
  );
}
