import { useState } from 'react';
import type { Components } from 'react-markdown';
import { fromMarkdown } from 'mdast-util-from-markdown';

import { DisclosureToggle } from '../../components/ui/DisclosureToggle';
import { useMessage } from '../../i18n';
import { message as productMessage } from '../../../../src/shared/i18n/messages';

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

const DETAILS_OPEN = /^\s*<details((?:\s[^>]*)?)>([\s\S]*)$/iu;
const DETAILS_CLOSE = /<\/details>\s*$/iu;
const SUMMARY = /^\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>\s*([\s\S]*)$/iu;
const EXPANDABLE_QUOTE = /^\s*<blockquote\s+expandable(?:\s[^>]*)?>([\s\S]*?)<\/blockquote>\s*$/iu;
const OPEN_ATTRIBUTE = /(?:^|\s)open(?:\s|=|$)/iu;

function parseBlocks(markdown: string): MdNode[] {
  return markdown.trim() ? (fromMarkdown(markdown).children as MdNode[]) : [];
}

function parseInline(markdown: string): MdNode[] {
  const first = parseBlocks(markdown.trim())[0];
  return first?.type === 'paragraph' ? (first.children ?? []) : [{ type: 'text', value: markdown.trim() }];
}

function countOpens(value: string): number {
  return (value.match(/<details[\s>]/giu) ?? []).length;
}

function countCloses(value: string): number {
  return (value.match(/<\/details>/giu) ?? []).length;
}

function detailsNode(attributes: string, summary: string | null, body: MdNode[]): MdNode {
  const children: MdNode[] = [];
  if (summary !== null) {
    children.push({ type: 'detailsSummary', data: { hName: 'summary' }, children: parseInline(summary) });
  }
  children.push(...body);
  return {
    type: 'detailsBlock',
    data: { hName: 'details', hProperties: { open: OPEN_ATTRIBUTE.test(attributes) } },
    children,
  };
}

function quoteNode(inner: string): MdNode {
  const lines = inner
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<cite(?:\s[^>]*)?>([\s\S]*?)<\/cite>/giu, (_m, credit: string) => `\n— ${credit.trim()}`)
    .replace(/<[^>]+>/gu, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    type: 'expandableQuote',
    data: { hName: 'expandable-quote' },
    children: lines.map((line) => ({ type: 'paragraph', children: [{ type: 'text', value: line }] })),
  };
}

function transform(parent: MdNode): void {
  const source = parent.children;
  if (!source) return;
  const out: MdNode[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const node = source[i]!;
    if (node.type !== 'html' || typeof node.value !== 'string') {
      transform(node);
      out.push(node);
      continue;
    }
    const quote = EXPANDABLE_QUOTE.exec(node.value);
    if (quote) {
      out.push(quoteNode(quote[1] ?? ''));
      continue;
    }
    const open = DETAILS_OPEN.exec(node.value);
    if (!open) {
      out.push(node);
      continue;
    }
    const attributes = open[1] ?? '';
    let rest = open[2] ?? '';
    if (DETAILS_CLOSE.test(rest) && countOpens(rest) + 1 === countCloses(rest)) {
      rest = rest.replace(DETAILS_CLOSE, '');
      const parts = SUMMARY.exec(rest);
      out.push(detailsNode(attributes, parts ? (parts[1] ?? '') : null, parseBlocks(parts ? (parts[2] ?? '') : rest)));
      continue;
    }
    const parts = SUMMARY.exec(rest);
    const summary = parts ? (parts[1] ?? '') : null;
    const body: MdNode[] = parseBlocks(parts ? (parts[2] ?? '') : rest);
    let depth = 1 + countOpens(rest) - countCloses(rest);
    let j = i + 1;
    for (; j < source.length; j += 1) {
      const next = source[j]!;
      if (next.type === 'html' && typeof next.value === 'string') {
        depth += countOpens(next.value) - countCloses(next.value);
        if (depth <= 0) break;
      }
      body.push(next);
    }
    out.push(detailsNode(attributes, summary, body));
    i = j;
  }
  parent.children = out;
  for (const child of out) if (child.type === 'detailsBlock') transform(child);
}

export function remarkRichBlocks() {
  return (tree: MdNode) => transform(tree);
}

const QUOTE_LONG_LINES = 4;
const QUOTE_LONG_CHARS = 200;

function ExpandableQuote({ children, text }: { children?: React.ReactNode; text: string }) {
  const m = useMessage();
  const [expanded, setExpanded] = useState(false);
  const long = text.split('\n').length > QUOTE_LONG_LINES || text.length > QUOTE_LONG_CHARS;
  return (
    <div data-course-expandable-quote className="flex flex-col gap-[4px]">
      <blockquote
        className="handbook-quote"
        style={
          long && !expanded
            ? {
                display: '-webkit-box',
                WebkitLineClamp: QUOTE_LONG_LINES,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              }
            : undefined
        }
      >
        {children}
      </blockquote>
      {long ? (
        <DisclosureToggle expanded={expanded} onToggle={() => setExpanded((value) => !value)}>
          {expanded
            ? m(productMessage('courses.ui.collapseQuote', {}))
            : m(productMessage('courses.ui.expandQuote', {}))}
        </DisclosureToggle>
      ) : null}
    </div>
  );
}

function plainText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(plainText).join('\n');
  if (typeof node === 'object' && node !== null && 'props' in node) {
    return plainText((node as { props: { children?: unknown } }).props.children);
  }
  return '';
}

export const richBlockComponents = {
  details: ({ children, open }: { children?: React.ReactNode; open?: boolean }) => (
    <details
      data-course-details
      open={open}
      className="rounded-md px-[12px] py-[8px] shadow-[inset_0_0_0_1px_var(--border)] [&[open]>summary]:mb-[8px] [&>*+*]:mt-[8px]"
    >
      {children}
    </details>
  ),
  summary: ({ children }: { children?: React.ReactNode }) => (
    <summary className="cursor-pointer text-[15px] font-semibold leading-[26px] text-text">{children}</summary>
  ),
  'expandable-quote': ({ children }: { children?: React.ReactNode }) => (
    <ExpandableQuote text={plainText(children)}>{children}</ExpandableQuote>
  ),
} as unknown as Components;
