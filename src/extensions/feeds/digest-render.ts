export interface DigestItem {
  actual_topic?: string;
  event_key?: string;
  new_fact?: string;
  source_item_ids?: number[];
  item_id: number;
  group: string;
  headline: string;
  summary?: string;
  paragraph: string;
  keyword?: string;
}

export interface DigestItemMeta {
  source_id?: number;
  url: string | null;
  display_name: string | null;
  source_identifier: string | null;
  source_kind: string | null;
  posted_at: string | null;
  title: string | null;
}

export const FEEDBACK_LEGEND = '目录可查看摘要与原文';

export interface RenderDigestBodyOptions {
  briefingDate: string;
  telegraphUrl: string | null;
  feedbackButtonLimit: number;
}

export type TelegramDigestRichText =
  | string
  | TelegramDigestRichText[]
  | { type: 'bold'; text: TelegramDigestRichText }
  | { type: 'url'; text: TelegramDigestRichText; url: string };

export interface TelegramDigestParagraphBlock {
  type: 'paragraph';
  text: TelegramDigestRichText;
}

export interface TelegramDigestListItem {
  blocks: TelegramDigestParagraphBlock[];
  type: '1';
  value: number;
}

export type TelegramDigestRichBlock =
  | TelegramDigestParagraphBlock
  | { type: 'heading'; text: TelegramDigestRichText; size: number }
  | { type: 'list'; items: TelegramDigestListItem[] }
  | { type: 'footer'; text: TelegramDigestRichText };

export function renderDigestBody(items: DigestItem[], opts: RenderDigestBodyOptions): string {
  const lines: string[] = [];
  lines.push(`🗞 *今日情报* · ${formatShortDate(opts.briefingDate)} · 共 ${items.length} 条`);
  lines.push(FEEDBACK_LEGEND + '（见下方按钮）');
  if (opts.telegraphUrl) {
    lines.push('');
    lines.push(`📖 [完整简报（段落版）↗](${opts.telegraphUrl})`);
  }

  let lastGroup: string | null = null;
  items.forEach((item, index) => {
    const n = index + 1;
    const group = item.group.trim();
    if (group && group !== lastGroup) {
      lines.push('');
      lines.push(`*${escapeLegacyMarkdown(group)}*`);
      lastGroup = group;
    }
    lines.push(`${n}. ${renderHeadlineWithKeyword(item.headline.trim(), item.keyword)}`);
    const summary = item.summary?.trim();
    if (summary) lines.push(escapeLegacyMarkdown(summary));
  });

  return lines.join('\n');
}

export function renderDigestRichBlocks(items: DigestItem[], opts: RenderDigestBodyOptions): TelegramDigestRichBlock[] {
  const blocks: TelegramDigestRichBlock[] = [
    { type: 'heading', size: 3, text: `🗞 今日情报 · ${formatShortDate(opts.briefingDate)} · 共 ${items.length} 条` },
    { type: 'paragraph', text: FEEDBACK_LEGEND + '（见下方按钮）' },
  ];

  if (opts.telegraphUrl) {
    blocks.push({
      type: 'paragraph',
      text: ['📖 ', { type: 'url', text: '完整简报（段落版）↗', url: opts.telegraphUrl }],
    });
  }

  let lastGroup: string | null = null;
  let currentList: Extract<TelegramDigestRichBlock, { type: 'list' }> | null = null;
  items.forEach((item, index) => {
    const group = item.group.trim();
    if (currentList === null || group !== lastGroup) {
      if (group) blocks.push({ type: 'heading', size: 5, text: group });
      currentList = { type: 'list', items: [] };
      blocks.push(currentList);
      lastGroup = group;
    }
    const itemBlocks: TelegramDigestParagraphBlock[] = [
      { type: 'paragraph', text: renderRichHeadline(item.headline.trim(), item.keyword) },
    ];
    const summary = item.summary?.trim();
    if (summary) itemBlocks.push({ type: 'paragraph', text: summary });
    currentList.items.push({
      type: '1',
      value: index + 1,
      blocks: itemBlocks,
    });
  });

  return blocks;
}

function formatShortDate(briefingDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(briefingDate);
  if (!m) return briefingDate;
  return `${Number(m[2])}/${Number(m[3])}`;
}

export function escapeLegacyMarkdown(text: string): string {
  return text.replace(/[\\_*`[\]]/g, (ch) => `\\${ch}`);
}

const MAX_FALLBACK_KEYWORD_CODEPOINTS = 16;

export function renderHeadlineWithKeyword(headline: string, keyword?: string): string {
  const span = resolveBoldSpan(headline, keyword);
  if (!span) return escapeLegacyMarkdown(headline);
  const before = escapeLegacyMarkdown(headline.slice(0, span.start));
  const term = escapeLegacyMarkdown(headline.slice(span.start, span.end));
  const after = escapeLegacyMarkdown(headline.slice(span.end));
  return `${before}*${term}*${after}`;
}

function renderRichHeadline(headline: string, keyword?: string): TelegramDigestRichText {
  const span = resolveBoldSpan(headline, keyword);
  if (!span) return headline;
  const parts: TelegramDigestRichText[] = [];
  if (span.start > 0) parts.push(headline.slice(0, span.start));
  parts.push({ type: 'bold', text: headline.slice(span.start, span.end) });
  if (span.end < headline.length) parts.push(headline.slice(span.end));
  return parts;
}

function resolveBoldSpan(headline: string, keyword?: string): { start: number; end: number } | null {
  const kw = keyword?.trim();
  if (kw) {
    const idx = headline.indexOf(kw);
    if (idx >= 0) return { start: idx, end: idx + kw.length };
  }
  const colon = headline.search(/[：:]/);
  if (colon > 0 && [...headline.slice(0, colon)].length <= MAX_FALLBACK_KEYWORD_CODEPOINTS) {
    return { start: 0, end: colon };
  }
  return null;
}
