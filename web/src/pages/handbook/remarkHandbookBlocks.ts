interface MarkdownNode {
  type?: string;
  value?: string;
  depth?: number;
  ordered?: boolean | null;
  lang?: string | null;
  children?: MarkdownNode[];
  data?: { hName?: string; hProperties?: Record<string, string> };
}

export const FIGURE_LANGS = new Set(['mermaid', 'figure-tables', 'figure-records', 'figure-timeline']);

export type CalloutKind = 'tip' | 'warning';

const CALLOUT_MARKER = /^\[!(TIP|WARNING)\][ \t]*\r?\n?/;
const TERM_SEPARATOR = /^[ \t]*[：:][ \t]*/;

function setProperty(node: MarkdownNode, name: string, value: string): void {
  node.data = { ...node.data, hProperties: { ...node.data?.hProperties, [name]: value } };
}

function markCallout(blockquote: MarkdownNode): void {
  const paragraph = blockquote.children?.[0];
  const first = paragraph?.type === 'paragraph' ? paragraph.children?.[0] : undefined;
  if (first?.type !== 'text' || typeof first.value !== 'string') return;
  const match = CALLOUT_MARKER.exec(first.value);
  if (!match) return;
  first.value = first.value.slice(match[0].length);
  if (first.value === '') paragraph!.children!.shift();
  if (paragraph!.children!.length === 0) blockquote.children!.shift();
  setProperty(blockquote, 'data-callout', match[1].toLowerCase());
}

function splitTermLead(item: MarkdownNode): { term: MarkdownNode; rest: MarkdownNode[] } | null {
  const paragraph = item.children?.[0];
  if (paragraph?.type !== 'paragraph') return null;
  const [strong, after, ...others] = paragraph.children ?? [];
  if (strong?.type !== 'strong' || after?.type !== 'text' || !TERM_SEPARATOR.test(after.value ?? '')) return null;
  const remainder = (after.value ?? '').replace(TERM_SEPARATOR, '');
  return { term: strong, rest: remainder ? [{ ...after, value: remainder }, ...others] : others };
}

function markTermList(list: MarkdownNode): void {
  const items = list.children ?? [];
  if (items.length === 0) return;
  const splits = items.map(splitTermLead);
  if (splits.some((split) => split === null)) return;
  setProperty(list, list.ordered ? 'data-steps' : 'data-term-list', '');
  items.forEach((item, index) => {
    const { term, rest } = splits[index]!;
    const termBlock: MarkdownNode = {
      type: 'paragraph',
      children: term.children ?? [],
      data: { hName: 'div', hProperties: { 'data-term': '' } },
    };
    const restBlock: MarkdownNode[] = rest.length
      ? [{ type: 'paragraph', children: rest, data: { hName: 'div', hProperties: { 'data-term-body': '' } } }]
      : [];
    item.children = [termBlock, ...restBlock, ...(item.children ?? []).slice(1)];
  });
}

function nodeText(node: MarkdownNode): string {
  return node.value ?? (node.children ?? []).map(nodeText).join('');
}

export function hasOwnNumber(title: string): boolean {
  return /^\s*\d+(?:\.\d+)*\s*[.．、)）]/.test(title);
}

function walk(node: MarkdownNode, visit: (node: MarkdownNode) => void): void {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

export function remarkHandbookBlocks(options: { chapterNumber: number | null; figureStart?: number }) {
  return (tree: MarkdownNode): void => {
    let section = 0;
    let figure = options.figureStart ?? 0;
    walk(tree, (node) => {
      if (node.type === 'blockquote') markCallout(node);
      else if (node.type === 'list') markTermList(node);
      else if (node.type === 'heading' && node.depth === 2 && options.chapterNumber !== null) {
        section += 1;
        if (!hasOwnNumber(nodeText(node))) setProperty(node, 'data-section-number', String(section));
      } else if (node.type === 'code' && node.lang && FIGURE_LANGS.has(node.lang)) {
        figure += 1;
        const label = options.chapterNumber === null ? String(figure) : `${options.chapterNumber}-${figure}`;
        setProperty(node, 'data-figure-number', label);
      }
    });
  };
}

export function chapterNumberFromPath(sourcePath: string): number | null {
  const match = /(?:^|\/)(\d+)-[^/]*$/.exec(sourcePath);
  return match ? Number.parseInt(match[1], 10) : null;
}
