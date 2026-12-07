import type Database from 'better-sqlite3';
import { cleanFeedSource } from './source-cleaning.js';

import { decodeXmlEntities, escapeRegExp } from './feed-xml.js';

export const BRIEFING_LOOKBACK_DAYS = 30;

const SHOWN_BRIEFING_MAX_CHARS = 8000;
const MAX_KEYWORD_MATCHES = 6;
const MAX_SEARCH_ENTRIES = 20;
const MAX_SEARCH_ITEMS = 10;
const EXCERPT_RADIUS = 160;
const QUOTE_PROBE_CHARS = 40;
const MIN_QUOTE_PROBE_CHARS = 12;
const QUOTE_LOOKBACK_DAYS = 90;
const MAX_QUERY_CHARS = 100;
const ITEM_TEXT_MAX_CHARS = 12_000;

export interface BriefingEntry {
  briefing_id: number;
  briefing_date: string;
  telegraph_url: string | null;
  number: number;
  group: string | null;
  headline: string;
  keyword: string | null;
  summary: string;
}

interface BriefingRow {
  id: number;
  briefing_date: string;
  telegraph_url: string | null;
  content_md: string;
}

const ITEM_LINE = /^(\d+)\.\s+(.*)$/;
const GROUP_LINE = /^\*(.+)\*$/;
const BOLD_SPAN = /(?<!\\)\*(.+?)(?<!\\)\*/;

function unescapeLegacyMarkdown(text: string): string {
  return text.replace(/\\([\\_*`[\]])/g, '$1');
}

export function parseBriefingEntries(row: BriefingRow): BriefingEntry[] {
  const entries: BriefingEntry[] = [];
  let group: string | null = null;
  let current: BriefingEntry | null = null;
  const summaryLines: string[] = [];

  const finish = () => {
    if (current) {
      current.summary = summaryLines.join('\n').trim();
      entries.push(current);
    }
    current = null;
    summaryLines.length = 0;
  };

  for (const rawLine of row.content_md.split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      finish();
      continue;
    }
    const item = ITEM_LINE.exec(line);
    if (item) {
      finish();
      const rawHeadline = item[2];
      const bold = BOLD_SPAN.exec(rawHeadline);
      current = {
        briefing_id: row.id,
        briefing_date: row.briefing_date,
        telegraph_url: row.telegraph_url,
        number: Number(item[1]),
        group,
        headline: unescapeLegacyMarkdown(rawHeadline.replace(/(?<!\\)\*/g, '')).trim(),
        keyword: bold ? unescapeLegacyMarkdown(bold[1]).trim() || null : null,
        summary: '',
      };
      continue;
    }
    if (current) {
      summaryLines.push(unescapeLegacyMarkdown(line));
      continue;
    }
    const heading = GROUP_LINE.exec(line);
    if (heading) group = unescapeLegacyMarkdown(heading[1]).trim();
  }
  finish();
  return entries;
}

function foldForMatch(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s*_`\\]+/g, '');
}

export function phraseMatcher(phrase: string): RegExp | null {
  const chars = [...foldForMatch(phrase)];
  if (chars.length === 0) return null;
  return new RegExp(chars.map((ch) => escapeRegExp(ch)).join('[\\s*_`\\\\]*'), 'iu');
}

export function feedItemPlainText(body: string): string {
  return decodeXmlEntities(
    body
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>|<\/h\d>/gi, '\n')
      .replace(/<[^<>]+>/g, ' '),
  )
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function selectBriefingRows(db: Database.Database, days: number): BriefingRow[] {
  return db
    .prepare(
      `
        SELECT id, briefing_date, telegraph_url, content_md
        FROM feed_briefings
        WHERE silent = 0
          AND item_count > 0
          AND date(briefing_date) >= date('now', ?)
        ORDER BY briefing_date DESC, id DESC
      `,
    )
    .all(`-${days} days`) as BriefingRow[];
}

function selectLatestBriefingRow(db: Database.Database): BriefingRow | undefined {
  return db
    .prepare(
      `
        SELECT id, briefing_date, telegraph_url, content_md
        FROM feed_briefings
        WHERE silent = 0 AND item_count > 0
        ORDER BY briefing_date DESC, id DESC
        LIMIT 1
      `,
    )
    .get() as BriefingRow | undefined;
}

function selectBriefingRowById(db: Database.Database, id: number): BriefingRow | undefined {
  return db
    .prepare(
      `
        SELECT id, briefing_date, telegraph_url, content_md
        FROM feed_briefings
        WHERE id = ? AND silent = 0 AND item_count > 0
      `,
    )
    .get(id) as BriefingRow | undefined;
}

function isDistinctiveKeyword(keyword: string): boolean {
  const folded = [...foldForMatch(keyword)];
  const hasCjk = folded.some((ch) => /\p{Script=Han}/u.test(ch));
  return folded.length >= (hasCjk ? 2 : 3);
}

export interface FeedChatBriefingContext {
  shown: BriefingRow | null;
  relation: 'quoted' | 'latest';
  namedEntries: BriefingEntry[];
}

export function selectFeedChatBriefingContext(
  db: Database.Database,
  messageText: string,
  quotedBriefingId: number | null = null,
): FeedChatBriefingContext {
  const quoted = quotedBriefingId === null ? undefined : selectBriefingRowById(db, quotedBriefingId);
  const shown = quoted ?? selectLatestBriefingRow(db) ?? null;
  const text = messageText.normalize('NFKC');
  const namedEntries: BriefingEntry[] = [];
  if (text.trim()) {
    for (const row of selectBriefingRows(db, BRIEFING_LOOKBACK_DAYS)) {
      if (shown && row.id === shown.id) continue;
      for (const entry of parseBriefingEntries(row)) {
        if (!entry.keyword || !isDistinctiveKeyword(entry.keyword)) continue;
        if (phraseMatcher(entry.keyword)?.test(text)) namedEntries.push(entry);
      }
      if (namedEntries.length >= MAX_KEYWORD_MATCHES) break;
    }
  }
  return { shown, relation: quoted ? 'quoted' : 'latest', namedEntries: namedEntries.slice(0, MAX_KEYWORD_MATCHES) };
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

const START_MARKER = '<!-- nanoclaw:feed-briefing-context:start -->';
const END_MARKER = '<!-- nanoclaw:feed-briefing-context:end -->';

export function renderFeedChatBriefingContext(context: FeedChatBriefingContext): string | null {
  if (!context.shown && context.namedEntries.length === 0) return null;
  const lines: string[] = [
    START_MARKER,
    '<feed_briefing_context>',
    'This chat is the feed briefing channel. Unless the reader says otherwise, a question here is about an item in a briefing below.',
    'Answer from these entries first. If the reader means something not shown here, call search_feed_briefings with the words they used before replying; use read_feed_item when the answer needs the source article. Never ask the reader to paste the text before you have searched.',
  ];
  if (context.shown) {
    const body = context.shown.content_md;
    const bounded =
      body.length > SHOWN_BRIEFING_MAX_CHARS ? `${body.slice(0, SHOWN_BRIEFING_MAX_CHARS)}\n[truncated]` : body;
    const telegraph = context.shown.telegraph_url ? ` telegraph="${escapeXml(context.shown.telegraph_url)}"` : '';
    lines.push(
      `<briefing date="${escapeXml(context.shown.briefing_date)}" relation="${context.relation}"${telegraph}>`,
    );
    lines.push(escapeXml(unescapeLegacyMarkdown(bounded)));
    lines.push('</briefing>');
  }
  if (context.namedEntries.length > 0) {
    lines.push('<other_entries_named_in_this_message>');
    for (const entry of context.namedEntries) {
      const group = entry.group ? ` group="${escapeXml(entry.group)}"` : '';
      lines.push(`<entry briefing_date="${escapeXml(entry.briefing_date)}" number="${entry.number}"${group}>`);
      lines.push(escapeXml(entry.headline));
      if (entry.summary) lines.push(escapeXml(entry.summary));
      lines.push('</entry>');
    }
    lines.push('</other_entries_named_in_this_message>');
  }
  lines.push('</feed_briefing_context>', END_MARKER);
  return lines.join('\n');
}

export function findBriefingByQuotedText(db: Database.Database, quotedText: string): number | null {
  const probe = [...foldForMatch(quotedText)].slice(0, QUOTE_PROBE_CHARS).join('');
  if ([...probe].length < MIN_QUOTE_PROBE_CHARS) return null;
  for (const row of selectBriefingRows(db, QUOTE_LOOKBACK_DAYS)) {
    if (foldForMatch(row.content_md).includes(probe)) return row.id;
  }
  return null;
}

export interface FeedReaderScope {
  isFeedChannelSession: boolean;
  feedTopic: { platformId: string; threadId: string | null } | null;
}

const CHAT_MESSAGE_KINDS = new Set(['chat', 'chat-sdk']);

interface PendingRow {
  id: string;
  kind: string;
  content: string;
  platform_id: string | null;
  thread_id: string | null;
}

interface ReaderTurn {
  text: string;
  quotedBriefingId: number | null;
  quotedText: string | null;
}

function parseJsonObject(content: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

function readerTurnOf(
  row: Pick<PendingRow, 'kind' | 'content' | 'platform_id' | 'thread_id'>,
  scope: FeedReaderScope,
): ReaderTurn | null {
  const record = parseJsonObject(row.content);
  if (CHAT_MESSAGE_KINDS.has(row.kind)) {
    const inFeedTopic =
      scope.feedTopic !== null &&
      row.platform_id === scope.feedTopic.platformId &&
      (row.thread_id ?? null) === scope.feedTopic.threadId;
    if (!scope.isFeedChannelSession && !inFeedTopic) return null;
    if (!record) return { text: row.content, quotedBriefingId: null, quotedText: null };
    const reply = record.reply as Record<string, unknown> | undefined;
    const quotedText = typeof reply?.text === 'string' && reply.text.length > 0 ? reply.text : null;
    const text = [record.text, quotedText]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join('\n');
    return { text, quotedBriefingId: null, quotedText };
  }
  if (row.kind === 'task' && record?.kind === 'feedback_alpha') {
    const briefingId = record.digest_briefing_id;
    return {
      text: typeof record.raw_text === 'string' ? record.raw_text : '',
      quotedBriefingId: typeof briefingId === 'number' && Number.isInteger(briefingId) ? briefingId : null,
      quotedText: null,
    };
  }
  return null;
}

export function feedChatBriefingBlock(
  feedDb: Database.Database,
  row: Pick<PendingRow, 'id' | 'kind' | 'content' | 'platform_id' | 'thread_id'>,
  scope: FeedReaderScope,
): string | null {
  const turn = readerTurnOf(row, scope);
  if (!turn) return null;
  const quotedBriefingId =
    turn.quotedBriefingId ?? (turn.quotedText ? findBriefingByQuotedText(feedDb, turn.quotedText) : null);
  return renderFeedChatBriefingContext(selectFeedChatBriefingContext(feedDb, turn.text, quotedBriefingId)) || null;
}

export interface BriefingSearchItem {
  item_id: number;
  briefing_id: number;
  briefing_date: string;
  title: string | null;
  source: string | null;
  url: string | null;
  excerpt: string;
}

export interface BriefingSearchResult {
  query: string;
  days: number;
  entries: BriefingEntry[];
  items: BriefingSearchItem[];
}

function excerptAround(text: string, match: RegExpExecArray): string {
  const start = Math.max(0, match.index - EXCERPT_RADIUS);
  const end = Math.min(text.length, match.index + match[0].length + EXCERPT_RADIUS);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

export function searchBriefings(db: Database.Database, query: string, days: number): BriefingSearchResult | null {
  if ([...query].length > MAX_QUERY_CHARS) return null;
  const matcher = phraseMatcher(query);
  if (!matcher) return null;

  const rows = selectBriefingRows(db, days);
  const entries: BriefingEntry[] = [];
  for (const row of rows) {
    for (const entry of parseBriefingEntries(row)) {
      const haystack = [entry.group ?? '', entry.headline, entry.summary].join('\n').normalize('NFKC');
      if (matcher.test(haystack)) entries.push(entry);
    }
  }

  const items: BriefingSearchItem[] = [];
  if (rows.length > 0) {
    const briefingDates = new Map(rows.map((row) => [row.id, row.briefing_date]));
    const placeholders = rows.map(() => '?').join(',');
    const candidates = db
      .prepare(
        `
          SELECT DISTINCT i.id AS item_id, s.briefing_id, i.title, i.url, i.body, src.display_name AS source
          FROM feed_scores s
          JOIN feed_items i ON i.id = s.item_id
          JOIN feed_sources src ON src.id = i.source_id
          WHERE s.briefing_id IN (${placeholders})
          ORDER BY s.briefing_id DESC, i.id ASC
        `,
      )
      .all(...rows.map((row) => row.id)) as Array<{
      item_id: number;
      briefing_id: number;
      title: string | null;
      url: string | null;
      body: string;
      source: string | null;
    }>;
    const seen = new Set<number>();
    for (const candidate of candidates) {
      if (seen.has(candidate.item_id)) continue;
      seen.add(candidate.item_id);
      const text = `${candidate.title ?? ''}\n${feedItemPlainText(candidate.body)}`.normalize('NFKC');
      const match = matcher.exec(text);
      if (!match) continue;
      items.push({
        item_id: candidate.item_id,
        briefing_id: candidate.briefing_id,
        briefing_date: briefingDates.get(candidate.briefing_id) ?? '',
        title: candidate.title,
        source: candidate.source,
        url: candidate.url,
        excerpt: excerptAround(text, match),
      });
      if (items.length >= MAX_SEARCH_ITEMS) break;
    }
  }

  return { query, days, entries: entries.slice(0, MAX_SEARCH_ENTRIES), items };
}

export interface FeedItemText {
  item_id: number;
  title: string | null;
  url: string | null;
  author: string | null;
  source: string | null;
  source_kind: string;
  posted_at: string | null;
  fetched_at: string;
  briefing_dates: string[];
  text: string;
  truncated: boolean;
}

export function readFullFeedSource(db: Database.Database, itemId: number): { text: string; version?: string } {
  const extraction = db
    .prepare(
      'SELECT e.text,e.version FROM feed_article_extractions e JOIN feed_items i ON i.id=e.item_id WHERE e.item_id=? AND e.url=i.url AND (e.source_version=i.body_version OR i.body_version IS NULL)',
    )
    .get(itemId) as { text: string; version: string } | undefined;
  if (extraction) return extraction;
  const source = db
    .prepare(
      `SELECT i.body,i.title,i.part_key,d.raw_body,d.version FROM feed_items i LEFT JOIN feed_items parent ON parent.id=i.parent_item_id LEFT JOIN feed_source_documents d ON d.item_id=COALESCE(parent.id,i.id) WHERE i.id=?`,
    )
    .get(itemId) as
    | { body: string; title: string; part_key: string | null; raw_body: string | null; version: string | null }
    | undefined;
  if (!source) return { text: '' };
  if (!source.raw_body) return { text: feedItemPlainText(source.body) };
  const root = source.part_key
    ? (db
        .prepare('SELECT title FROM feed_items WHERE id=(SELECT parent_item_id FROM feed_items WHERE id=?)')
        .get(itemId) as { title: string })
    : null;
  const prepared = cleanFeedSource(source.raw_body, root?.title ?? source.title, Number.MAX_SAFE_INTEGER);
  return {
    text: source.part_key
      ? (prepared.fragments.find((fragment) => fragment.part_key === source.part_key)?.text ??
        feedItemPlainText(source.body))
      : prepared.text,
    version: source.version ?? undefined,
  };
}
export function readFeedItemText(
  db: Database.Database,
  itemId: number,
  offset = 0,
): (FeedItemText & { next_offset: number | null; body_version?: string }) | null {
  const row = db
    .prepare(
      `
        SELECT i.id, i.title, i.url, i.author, i.body, i.posted_at, i.fetched_at,
               src.display_name AS source, src.kind AS source_kind
        FROM feed_items i
        JOIN feed_sources src ON src.id = i.source_id
        WHERE i.id = ?
      `,
    )
    .get(itemId) as
    | {
        id: number;
        title: string | null;
        url: string | null;
        author: string | null;
        body: string;
        posted_at: string | null;
        fetched_at: string;
        source: string | null;
        source_kind: string;
      }
    | undefined;
  if (!row) return null;
  const briefingDates = (
    db
      .prepare(
        `
          SELECT DISTINCT b.briefing_date
          FROM feed_scores s
          JOIN feed_briefings b ON b.id = s.briefing_id
          WHERE s.item_id = ?
          ORDER BY b.briefing_date
        `,
      )
      .all(itemId) as Array<{ briefing_date: string }>
  ).map((entry) => entry.briefing_date);
  const saved = readFullFeedSource(db, itemId);
  const text = saved.text;
  const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  const next = start + ITEM_TEXT_MAX_CHARS;
  return {
    item_id: row.id,
    title: row.title,
    url: row.url,
    author: row.author,
    source: row.source,
    source_kind: row.source_kind,
    posted_at: row.posted_at,
    fetched_at: row.fetched_at,
    briefing_dates: briefingDates,
    text: text.slice(start, next),
    truncated: text.length > next,
    next_offset: text.length > next ? next : null,
    body_version: saved?.version,
  };
}
