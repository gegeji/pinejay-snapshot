import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

export const TELEGRAM_PAGE_LIMIT = 1800;
const HTML_PAGE_LIMIT = 30000;
const INDENT = '\u3000';
const QUOTE_PREFIX = '│ ';

export interface TelegramSpan {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  href?: string;
}
export type TelegramLine = TelegramSpan[];
export type TelegramBlock =
  | { kind: 'text'; lines: TelegramLine[]; quote?: boolean; heading?: { depth: number; title: string } }
  | { kind: 'code'; lang: string; lines: string[] };
export interface TelegramRendered {
  text: string;
  html: string;
  markdownV2: string;
}
export interface TelegramChapter {
  title: string;
  blocks: TelegramBlock[];
}
export interface TelegramPage {
  title: string;
  blocks: TelegramBlock[];
}
type Format = 'html' | 'markdownV2' | 'plain';
type Style = Omit<TelegramSpan, 'text'>;

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
  checked?: boolean | null;
  url?: string;
  alt?: string | null;
  lang?: string | null;
  label?: string | null;
  identifier?: string;
}

const length = (text: string): number => Array.from(text).length;

function parse(markdown: string): MdNode {
  const root = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as unknown as MdNode;
  const definitions = new Map(
    (root.children ?? []).filter((node) => node.type === 'definition').map((node) => [node.identifier, node.url]),
  );
  function resolve(node: MdNode): void {
    if (node.type === 'linkReference' || node.type === 'imageReference') {
      node.url = definitions.get(node.identifier);
      node.type = node.type === 'linkReference' ? 'link' : 'image';
    }
    node.children?.forEach(resolve);
  }
  resolve(root);
  return root;
}

function safeHref(url: string | undefined): string | undefined {
  if (!url || length(url) > 2048) return undefined;
  try {
    const protocol = new URL(url).protocol;
    return ['http:', 'https:', 'mailto:', 'tg:'].includes(protocol) ? url : undefined;
  } catch {
    return undefined;
  }
}

const stripHtml = (value: string | undefined): string => (value ?? '').replace(/<[^>]*>/g, '');

function sameStyle(a: TelegramSpan, b: TelegramSpan): boolean {
  return (
    !!a.bold === !!b.bold &&
    !!a.italic === !!b.italic &&
    !!a.strike === !!b.strike &&
    !!a.code === !!b.code &&
    a.href === b.href
  );
}

function normalizeLine(line: TelegramLine): TelegramLine {
  const out: TelegramLine = [];
  for (const span of line) {
    if (!span.text) continue;
    const last = out.at(-1);
    if (last && sameStyle(last, span)) last.text += span.text;
    else out.push({ ...span });
  }
  return out;
}

function pushText(out: TelegramLine[], text: string, style: Style): void {
  text.split('\n').forEach((part, index) => {
    if (index > 0) out.push([]);
    if (part) out.at(-1)!.push({ ...style, text: part });
  });
}

function inline(nodes: MdNode[] | undefined, style: Style, out: TelegramLine[]): void {
  for (const node of nodes ?? []) {
    switch (node.type) {
      case 'text':
        pushText(out, node.value ?? '', style);
        break;
      case 'strong':
        inline(node.children, { ...style, bold: true }, out);
        break;
      case 'emphasis':
        inline(node.children, { ...style, italic: true }, out);
        break;
      case 'delete':
        inline(node.children, { ...style, strike: true }, out);
        break;
      case 'inlineCode':
        pushText(out, (node.value ?? '').replace(/\n/g, ' '), { ...style, code: true });
        break;
      case 'break':
        out.push([]);
        break;
      case 'link': {
        const href = safeHref(node.url);
        inline(node.children, href ? { ...style, href } : style, out);
        break;
      }
      case 'image': {
        const href = safeHref(node.url);
        pushText(out, node.alt || node.url || '', href ? { ...style, href } : style);
        break;
      }
      case 'imageReference':
        pushText(out, node.alt ?? '', style);
        break;
      case 'html':
        pushText(out, stripHtml(node.value), style);
        break;
      case 'footnoteReference':
        pushText(out, `[${node.label ?? node.identifier ?? ''}]`, style);
        break;
      default:
        if (node.children) inline(node.children, style, out);
        else if (node.value) pushText(out, node.value, style);
    }
  }
}

function inlineLines(nodes: MdNode[] | undefined, style: Style = {}): TelegramLine[] {
  const out: TelegramLine[] = [[]];
  inline(nodes, style, out);
  return out.map(normalizeLine);
}

const plainLine = (line: TelegramLine): string => line.map((span) => span.text).join('');

function blockLines(block: TelegramBlock): TelegramLine[] {
  if (block.kind === 'code') return block.lines.map((line) => (line ? [{ text: line, code: true }] : []));
  return block.lines;
}

function nestedLines(children: MdNode[] | undefined, gap: boolean): TelegramLine[] {
  const blocks: TelegramBlock[] = [];
  convert(children ?? [], blocks);
  const lines: TelegramLine[] = [];
  blocks.forEach((block, index) => {
    if (gap && index > 0) lines.push([]);
    lines.push(...blockLines(block));
  });
  return lines;
}

function listLines(list: MdNode, depth: number): TelegramLine[] {
  const lines: TelegramLine[] = [];
  const pad = INDENT.repeat(depth);
  (list.children ?? []).forEach((item, index) => {
    const marker =
      item.checked === true
        ? '☑ '
        : item.checked === false
          ? '☐ '
          : list.ordered
            ? `${(list.start ?? 1) + index}. `
            : '• ';
    let first = true;
    for (const child of item.children ?? []) {
      if (child.type === 'list') {
        if (first) lines.push([{ text: pad + marker.trimEnd() }]);
        first = false;
        lines.push(...listLines(child, depth + 1));
        continue;
      }
      for (const line of nestedLines([child], false)) {
        lines.push(normalizeLine([{ text: first ? pad + marker : pad + INDENT }, ...line]));
        first = false;
      }
    }
    if (first) lines.push([{ text: pad + marker.trimEnd() }]);
  });
  return lines;
}

function tableLines(table: MdNode): TelegramLine[] {
  const [head, ...rows] = table.children ?? [];
  const cellSpans = (cell: MdNode): TelegramSpan[] =>
    inlineLines(cell.children).flatMap((line, index) => (index > 0 ? [{ text: ' ' }, ...line] : line));
  const names = (head?.children ?? []).map((cell) => plainLine(cellSpans(cell)).trim());
  if (!rows.length) return names.some(Boolean) ? [[{ text: names.filter(Boolean).join('；') }]] : [];
  return rows.map((row) => {
    const line: TelegramLine = [];
    (row.children ?? []).forEach((cell, index) => {
      const value = cellSpans(cell);
      if (!plainLine(value).trim()) return;
      if (line.length) line.push({ text: '；' });
      if (names[index]) line.push({ text: `${names[index]}：` });
      line.push(...value);
    });
    return normalizeLine(line);
  });
}

function convert(nodes: MdNode[], out: TelegramBlock[]): void {
  for (const node of nodes) {
    switch (node.type) {
      case 'heading': {
        const lines = inlineLines(node.children, { bold: true });
        const title = lines.map(plainLine).join(' ').replace(/\s+/g, ' ').trim();
        out.push({ kind: 'text', lines, heading: { depth: node.depth ?? 1, title } });
        break;
      }
      case 'paragraph':
        out.push({ kind: 'text', lines: inlineLines(node.children) });
        break;
      case 'html': {
        const text = stripHtml(node.value).trim();
        if (text) out.push({ kind: 'text', lines: inlineLines([{ type: 'text', value: text }]) });
        break;
      }
      case 'code':
        out.push({ kind: 'code', lang: node.lang ?? '', lines: (node.value ?? '').split('\n') });
        break;
      case 'blockquote':
        out.push({ kind: 'text', quote: true, lines: nestedLines(node.children, true) });
        break;
      case 'list':
        out.push({ kind: 'text', lines: listLines(node, 0) });
        break;
      case 'table':
        out.push({ kind: 'text', quote: true, lines: tableLines(node) });
        break;
      case 'footnoteDefinition': {
        const lines = nestedLines(node.children, false);
        lines[0] = normalizeLine([{ text: `[${node.label ?? node.identifier ?? ''}] ` }, ...(lines[0] ?? [])]);
        out.push({ kind: 'text', lines });
        break;
      }
      case 'thematicBreak':
      case 'definition':
      case 'yaml':
        break;
      default:
        if (node.children) convert(node.children, out);
    }
  }
}

export function markdownBlocks(markdown: string): TelegramBlock[] {
  const out: TelegramBlock[] = [];
  convert(parse(markdown).children ?? [], out);
  return out.filter((block) => block.kind === 'code' || block.lines.some((line) => line.length > 0));
}

export function textBlock(text: string, style: Style = {}): TelegramBlock {
  return { kind: 'text', lines: text.split('\n').map((line) => normalizeLine([{ ...style, text: line }])) };
}

export function headingBlock(title: string, depth = 2): TelegramBlock {
  return { kind: 'text', lines: [normalizeLine([{ text: title, bold: true }])], heading: { depth, title } };
}

export function markdownListBlock(entries: readonly string[], ordered: boolean): TelegramBlock {
  const lines: TelegramLine[] = [];
  entries.forEach((entry, index) => {
    const marker = ordered ? `${index + 1}. ` : '• ';
    const body = markdownBlocks(entry).flatMap(blockLines);
    if (!body.length) body.push([]);
    body.forEach((line, row) => lines.push(normalizeLine([{ text: row === 0 ? marker : INDENT }, ...line])));
  });
  return { kind: 'text', lines };
}

export function markdownChapters(markdown: string, fallbackTitle: string): TelegramChapter[] {
  const chapters: TelegramChapter[] = [];
  let current: TelegramChapter | null = null;
  for (const block of markdownBlocks(markdown)) {
    if (block.kind === 'text' && block.heading?.depth === 2) {
      current = { title: block.heading.title || fallbackTitle, blocks: [block] };
      chapters.push(current);
      continue;
    }
    if (!current) {
      current = { title: fallbackTitle, blocks: [headingBlock(fallbackTitle)] };
      chapters.push(current);
    }
    current.blocks.push(block);
  }
  return chapters;
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const escapeMarkdownV2 = (text: string): string => text.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
const escapeMarkdownV2Code = (text: string): string => text.replace(/[`\\]/g, '\\$&');

function renderSpan(span: TelegramSpan, format: Format, inLink: boolean): string {
  if (format === 'plain') return span.text;
  if (span.code && !inLink)
    return format === 'html' ? `<code>${escapeHtml(span.text)}</code>` : `\`${escapeMarkdownV2Code(span.text)}\``;
  const [italic, bold, strike] =
    format === 'html'
      ? [
          ['<i>', '</i>'],
          ['<b>', '</b>'],
          ['<s>', '</s>'],
        ]
      : [
          ['_', '_'],
          ['*', '*'],
          ['~', '~'],
        ];
  let text = format === 'html' ? escapeHtml(span.text) : escapeMarkdownV2(span.text);
  if (span.italic) text = italic[0] + text + italic[1];
  if (span.bold) text = bold[0] + text + bold[1];
  if (span.strike) text = strike[0] + text + strike[1];
  return text;
}

function renderLine(line: TelegramLine, format: Format): string {
  let out = '';
  for (let start = 0; start < line.length;) {
    const href = line[start].href;
    let end = start;
    while (end < line.length && line[end].href === href) end++;
    const group = line.slice(start, end);
    const inner = group.map((span) => renderSpan(span, format, !!href)).join('');
    if (!href) out += inner;
    else if (format === 'html') out += `<a href="${escapeHtml(href)}">${inner}</a>`;
    else if (format === 'markdownV2') out += `[${inner}](${href.replace(/[)\\]/g, '\\$&')})`;
    else out += inner;
    start = end;
  }
  return out;
}

function renderBlock(block: TelegramBlock, format: Format): string {
  if (block.kind === 'code') {
    const body = block.lines.join('\n');
    const lang = /^[\w+#.-]{1,32}$/.test(block.lang) ? block.lang : '';
    if (format === 'html')
      return `<pre>${lang ? `<code class="language-${lang}">` : '<code>'}${escapeHtml(body)}</code></pre>`;
    if (format === 'markdownV2') return `\`\`\`${lang}\n${escapeMarkdownV2Code(body)}\n\`\`\``;
    return body;
  }
  const lines = block.lines.map((line) => renderLine(line, format));
  if (!block.quote) return lines.join(format === 'html' ? '<br>' : '\n');
  if (format === 'html') return `<blockquote>${lines.join('<br>')}</blockquote>`;
  if (format === 'markdownV2') return lines.map((line) => `>${line}`).join('\n');
  return lines.map((line) => QUOTE_PREFIX + line).join('\n');
}

export function renderTelegramBlocks(blocks: readonly TelegramBlock[]): TelegramRendered {
  const render = (format: Format) =>
    blocks.map((block) => renderBlock(block, format)).join(format === 'html' ? '<br><br>' : '\n\n');
  return { text: render('plain'), html: render('html'), markdownV2: render('markdownV2') };
}

interface Cost {
  plain: number;
  html: number;
}
const SEPARATOR: Cost = { plain: 2, html: 8 };
function cost(blocks: readonly TelegramBlock[]): Cost {
  if (!blocks.length) return { plain: 0, html: 0 };
  const rendered = renderTelegramBlocks(blocks);
  return { plain: length(rendered.text), html: length(rendered.html) };
}
const add = (a: Cost, b: Cost): Cost => ({ plain: a.plain + b.plain, html: a.html + b.html });
const within = (value: Cost, limit: number): boolean => value.plain <= limit && value.html <= HTML_PAGE_LIMIT;

function splitLine(line: TelegramLine, size: number): TelegramLine[] {
  const pieces: TelegramLine[] = [[]];
  let used = 0;
  for (const span of line) {
    const chars = Array.from(span.text);
    for (let i = 0; i < chars.length;) {
      if (used === size) {
        pieces.push([]);
        used = 0;
      }
      const take = chars.slice(i, i + size - used);
      pieces.at(-1)!.push({ ...span, text: take.join('') });
      used += take.length;
      i += take.length;
    }
  }
  return pieces;
}

function splitBlock(block: TelegramBlock, room: (piece: number) => number): TelegramBlock[] {
  const quote = block.kind === 'text' && !!block.quote;
  const prefix = quote ? length(QUOTE_PREFIX) : 0;
  const size = Math.max(1, Math.min(room(0), room(1)) - prefix);
  const make = (lines: TelegramLine[]): TelegramBlock =>
    block.kind === 'code'
      ? { kind: 'code', lang: block.lang, lines: lines.map(plainLine) }
      : { kind: 'text', lines, ...(quote ? { quote: true } : {}) };
  const source: TelegramLine[] =
    block.kind === 'code' ? block.lines.map((line) => (line ? [{ text: line }] : [])) : block.lines;
  const bounded = (line: TelegramLine): TelegramLine[] => {
    const count = length(plainLine(line));
    if (count <= size && length(renderLine(line, 'html')) <= HTML_PAGE_LIMIT - 2048) return [line];
    return splitLine(line, Math.max(1, Math.min(size, Math.floor(count / 2)))).flatMap(bounded);
  };
  const lines = source.flatMap(bounded);
  const lineCost = (line: TelegramLine): Cost => ({
    plain: prefix + length(plainLine(line)),
    html: length(block.kind === 'code' ? escapeHtml(plainLine(line)) : renderLine(line, 'html')) + 4,
  });
  const wrapper: Cost = { plain: 0, html: 64 };
  const pieces: TelegramBlock[] = [];
  let current: TelegramLine[] = [];
  let used = wrapper;
  for (const line of lines) {
    const next = add(used, add(lineCost(line), { plain: current.length ? 1 : 0, html: 0 }));
    if (current.length && !within(next, room(pieces.length))) {
      pieces.push(make(current));
      current = [];
      used = add(wrapper, lineCost(line));
    } else used = next;
    current.push(line);
  }
  if (current.length) pieces.push(make(current));
  return pieces;
}

export function paginateBlocks(
  title: string,
  blocks: readonly TelegramBlock[],
  limit = TELEGRAM_PAGE_LIMIT,
): TelegramPage[] {
  const continued = `${Array.from(title).slice(0, 80).join('')}（续）`;
  const continuation = headingBlock(continued);
  const continuationCost = cost([continuation]);
  const pages: TelegramPage[] = [];
  let current: TelegramPage = { title, blocks: [] };
  let used: Cost = { plain: 0, html: 0 };
  const withBlock = (size: Cost): Cost => (current.blocks.length ? add(add(used, SEPARATOR), size) : size);
  const fits = (size: Cost): boolean => within(withBlock(size), limit);
  const hasContent = (): boolean => current.blocks.some((block) => block.kind !== 'text' || !block.heading);
  const place = (block: TelegramBlock, size: Cost): void => {
    used = withBlock(size);
    current.blocks.push(block);
  };
  const nextPage = (): void => {
    pages.push(current);
    current = { title: continued, blocks: [continuation] };
    used = continuationCost;
  };
  const fullRoom = limit - continuationCost.plain - SEPARATOR.plain;
  blocks.forEach((block, index) => {
    const size = cost([block]);
    const next = blocks[index + 1];
    const together = block.kind === 'text' && block.heading && next ? add(add(size, SEPARATOR), cost([next])) : size;
    if (fits(together) || (fits(size) && together.plain > fullRoom)) {
      place(block, size);
      return;
    }
    if (hasContent()) nextPage();
    if (fits(size)) {
      place(block, size);
      return;
    }
    const firstRoom = limit - used.plain - (current.blocks.length ? SEPARATOR.plain : 0);
    for (const piece of splitBlock(block, (n) => (n === 0 ? firstRoom : fullRoom))) {
      const pieceSize = cost([piece]);
      if (!fits(pieceSize)) nextPage();
      place(piece, pieceSize);
    }
  });
  if (current.blocks.length) pages.push(current);
  return pages;
}
