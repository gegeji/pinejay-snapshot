import { createHash } from 'node:crypto';

import { parse, type DefaultTreeAdapterMap } from 'parse5';

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];

export type LibraryFileKind = 'html' | 'text';

const SKIPPED = new Set(['script', 'style', 'nav', 'head', 'noscript', 'template', 'svg', 'math', 'img', 'iframe']);
const BLOCKS = new Set([
  'p',
  'li',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'pre',
  'dt',
  'dd',
  'figcaption',
  'caption',
  'td',
  'th',
  'div',
  'section',
  'article',
  'aside',
  'header',
  'footer',
  'main',
  'figure',
  'ul',
  'ol',
  'dl',
  'table',
  'tbody',
  'thead',
  'tr',
  'body',
  'address',
  'hr',
]);

function isElement(node: Node): node is Element {
  return 'tagName' in node;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function inlineText(node: Node): string {
  if (node.nodeName === '#text') return (node as DefaultTreeAdapterMap['textNode']).value;
  if (!isElement(node)) return '';
  if (SKIPPED.has(node.tagName)) return '';
  if (node.tagName === 'br') return ' ';
  return node.childNodes.map(inlineText).join('');
}

function hasBlockDescendant(element: Element): boolean {
  for (const child of element.childNodes) {
    if (!isElement(child) || SKIPPED.has(child.tagName)) continue;
    if (BLOCKS.has(child.tagName) || hasBlockDescendant(child)) return true;
  }
  return false;
}

function walk(element: Element, out: string[]): void {
  if (SKIPPED.has(element.tagName)) return;
  if (!hasBlockDescendant(element)) {
    const text = collapse(inlineText(element));
    if (text) out.push(text);
    return;
  }
  let loose = '';
  const flush = () => {
    const text = collapse(loose);
    if (text) out.push(text);
    loose = '';
  };
  for (const child of element.childNodes) {
    if (isElement(child) && !SKIPPED.has(child.tagName) && (BLOCKS.has(child.tagName) || hasBlockDescendant(child))) {
      flush();
      walk(child, out);
    } else {
      loose += inlineText(child);
    }
  }
  flush();
}

function findBody(node: Node): Element | null {
  if (isElement(node) && node.tagName === 'body') return node;
  if (!('childNodes' in node)) return null;
  for (const child of node.childNodes) {
    const found = findBody(child);
    if (found) return found;
  }
  return null;
}

function findTitle(node: Node, tag: string, accept: (value: string) => boolean): string | null {
  if (isElement(node)) {
    if (node.tagName === tag) {
      const text = collapse(inlineText(node));
      if (accept(text)) return text;
    }
    if (SKIPPED.has(node.tagName) && !(tag === 'title' && node.tagName === 'head')) return null;
  }
  if (!('childNodes' in node)) return null;
  for (const child of node.childNodes) {
    const found = findTitle(child, tag, accept);
    if (found !== null) return found;
  }
  return null;
}

export function hasLibraryTitle(value: string | null): value is string {
  return value !== null && value.trim() !== '' && value.trim().toLowerCase() !== 'unknown';
}

export interface SplitDocument {
  readonly title: string | null;
  readonly paragraphs: readonly string[];
}

export function splitHtml(html: string, acceptTitle: (value: string) => boolean = Boolean): SplitDocument {
  const document = parse(html);
  const body = findBody(document);
  const paragraphs: string[] = [];
  if (body) walk(body, paragraphs);
  const title =
    findTitle(document, 'title', acceptTitle) ??
    (body && (findTitle(body, 'h1', acceptTitle) ?? findTitle(body, 'h2', acceptTitle)));
  return { title, paragraphs };
}

export function splitText(text: string): SplitDocument {
  const normalized = text.replace(/\r\n?/g, '\n');
  const hasBlankLine = /\n[ \t]*\n/.test(normalized);
  const parts = hasBlankLine ? normalized.split(/\n[ \t]*\n/) : normalized.split('\n');
  return { title: null, paragraphs: parts.map(collapse).filter((part) => part.length > 0) };
}

export function splitLibraryFile(kind: LibraryFileKind, content: string): SplitDocument {
  return kind === 'html' ? splitHtml(content, hasLibraryTitle) : splitText(content);
}

export function libraryFileKind(fileName: string): LibraryFileKind | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.xhtml') || lower.endsWith('.htm')) return 'html';
  if (lower.endsWith('.txt')) return 'text';
  return null;
}

export function contentDigest(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}
