import type Database from 'better-sqlite3';

import { newId } from '../../shared/contracts/shared/ids.js';

export interface EmailDigestReaderCard {
  title: string;
  body: string;
}

export interface EmailDigestReader {
  id: string;
  logicalChannelId: string;
  cards: EmailDigestReaderCard[];
}

interface EmailDigestReaderRow {
  id: string;
  logical_channel_id: string;
  cards_json: string;
}

const MAX_BODY_CHARS = 3000;

export function createEmailDigestReader(
  db: Database.Database,
  args: { logicalChannelId: string; contentMd: string; now?: string },
): EmailDigestReader {
  const reader: EmailDigestReader = {
    id: newId('emr'),
    logicalChannelId: args.logicalChannelId,
    cards: buildEmailDigestCards(args.contentMd),
  };
  db.prepare(
    `INSERT INTO email_digest_readers (id, logical_channel_id, content_md, cards_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    reader.id,
    args.logicalChannelId,
    args.contentMd,
    JSON.stringify(reader.cards),
    args.now ?? new Date().toISOString(),
  );
  return reader;
}

export function readEmailDigestReader(db: Database.Database, readerId: string): EmailDigestReader | null {
  const row = db
    .prepare(`SELECT id, logical_channel_id, cards_json FROM email_digest_readers WHERE id = ?`)
    .get(readerId) as EmailDigestReaderRow | undefined;
  if (!row) return null;
  return {
    id: row.id,
    logicalChannelId: row.logical_channel_id,
    cards: parseCardsJson(row.cards_json),
  };
}

export function renderEmailDigestReaderPage(reader: EmailDigestReader, page: number): string {
  const safePage = clampPage(page, reader.cards.length);
  const card = reader.cards[safePage] ?? { title: '邮件摘要', body: '没有可显示内容。' };
  const body = truncate(card.body.trim(), MAX_BODY_CHARS);
  return [
    '邮件摘要',
    `当前 ${safePage + 1} / ${reader.cards.length}`,
    '',
    card.title,
    '',
    body || '没有可显示内容。',
  ].join('\n');
}

export function buildEmailDigestReaderKeyboard(
  reader: EmailDigestReader,
  page: number,
): Array<Array<{ text: string; callback_data: string }>> {
  const safePage = clampPage(page, reader.cards.length);
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  const nav: Array<{ text: string; callback_data: string }> = [];
  if (safePage > 0) {
    nav.push({ text: '上一条', callback_data: `emr:${reader.id}:${safePage - 1}` });
  }
  if (safePage < reader.cards.length - 1) {
    nav.push({ text: '下一条', callback_data: `emr:${reader.id}:${safePage + 1}` });
  }
  if (nav.length > 0) rows.push(nav);
  rows.push([{ text: '关闭', callback_data: `emr:${reader.id}:close` }]);
  return rows;
}

export function parseEmailReaderCallbackData(data: string): { readerId: string; page: number | 'close' } | null {
  if (!data.startsWith('emr:')) return null;
  const parts = data.split(':');
  if (parts.length !== 3) return null;
  const [, readerId, pageRaw] = parts;
  if (!readerId) return null;
  if (pageRaw === 'close') return { readerId, page: 'close' };
  const page = Number(pageRaw);
  if (!Number.isInteger(page) || page < 0) return null;
  return { readerId, page };
}

interface PreparedLine {
  text: string;
  indent: number;
}

interface SectionBlock {
  heading: string | null;
  lines: PreparedLine[];
}

export function buildEmailDigestCards(contentMd: string): EmailDigestReaderCard[] {
  const prepared = stripWrappingCodeFence(contentMd)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => prepareLine(line))
    .filter((line): line is PreparedLine => line !== null);
  if (prepared.length === 0) return [{ title: '邮件摘要', body: '没有可显示内容。' }];

  const baseIndent = prepared
    .filter((line) => isListStart(line.text))
    .reduce((min, line) => Math.min(min, line.indent), Number.POSITIVE_INFINITY);

  const sectionCards = collectItemBlocks(prepared, baseIndent).map((block) => blockToCard(block, baseIndent));

  const preamble = collectPreamble(prepared, baseIndent);

  if (sectionCards.length === 0) {
    return [{ title: firstNonStructuralLine(prepared) ?? '邮件摘要', body: prepared.map((l) => l.text).join('\n') }];
  }

  const overview: EmailDigestReaderCard = {
    title: '总览',
    body: [
      ...preamble,
      ...(preamble.length > 0 ? [''] : []),
      ...sectionCards.map((card, i) => `${i + 1}. ${card.title}`),
    ].join('\n'),
  };
  return [overview, ...sectionCards];
}

function prepareLine(raw: string): PreparedLine | null {
  const leading = raw.match(/^[ \t]*/)?.[0] ?? '';
  const indent = leading.replace(/\t/g, '  ').length;
  const text = cleanLine(raw);
  if (!text) return null;
  return { text, indent };
}

function firstNonStructuralLine(lines: PreparedLine[]): string | undefined {
  return lines.find((line) => !isSectionHeading(line.text) && !isListStart(line.text))?.text;
}

const MAX_PREAMBLE_LINES = 4;
function collectPreamble(lines: PreparedLine[], baseIndent: number): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (isSectionHeading(line.text)) break;
    if (isListStart(line.text) && line.indent <= baseIndent) break;
    out.push(line.text);
    if (out.length >= MAX_PREAMBLE_LINES) break;
  }
  return out;
}

function collectItemBlocks(lines: PreparedLine[], baseIndent: number): SectionBlock[] {
  const blocks: SectionBlock[] = [];
  let heading: string | null = null;
  let current: PreparedLine[] | null = null;
  const flush = (): void => {
    if (current && current.length > 0) blocks.push({ heading, lines: current });
    current = null;
  };
  for (const line of lines) {
    if (isSectionHeading(line.text)) {
      flush();
      heading = stripHeadingMarker(line.text).trim() || null;
      continue;
    }
    if (isListStart(line.text) && line.indent <= baseIndent) {
      flush();
      current = [line];
      continue;
    }
    if (current) current.push(line);
  }
  flush();
  return blocks;
}

function blockToCard(block: SectionBlock, baseIndent: number): EmailDigestReaderCard {
  const [head, ...rest] = block.lines;
  const rawTitle = stripListMarker(stripHeadingMarker(head?.text ?? '')).trim() || '邮件条目';
  const title = block.heading ? `${block.heading} · ${rawTitle}` : rawTitle;
  const bodyLines = rest.map((line) => ' '.repeat(Math.max(0, line.indent - baseIndent)) + line.text);
  return { title, body: bodyLines.join('\n') };
}

function isListStart(line: string): boolean {
  return /^(\d+[.)]|[-*•])\s+/.test(line);
}

function isSectionHeading(line: string): boolean {
  return /^#{1,4}\s+/.test(line);
}

function stripHeadingMarker(line: string): string {
  return line.replace(/^#{1,4}\s+/, '');
}

function stripListMarker(line: string): string {
  return line.replace(/^(\d+[.)]|[-*•])\s+/, '');
}

function cleanLine(line: string): string {
  return line
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '*$1*')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .trim();
}

function stripWrappingCodeFence(value: string): string {
  const trimmed = value.trim();
  const match = trimmed.match(/^```(?:\w+)?\n([\s\S]*?)\n```$/);
  return match ? (match[1] ?? '') : value;
}

function truncate(value: string, max: number): string {
  const chars = Array.from(value);
  const cut = chars.length <= max ? value : `${chars.slice(0, max - 1).join('')}…`;
  return (cut.match(/\*/g) ?? []).length % 2 === 1 ? `${cut}*` : cut;
}

function clampPage(page: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(Math.max(page, 0), total - 1);
}

function parseCardsJson(value: string): EmailDigestReaderCard[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.every((card) => card && typeof card.title === 'string' && typeof card.body === 'string')
    ) {
      return parsed;
    }
  } catch {}
  return [{ title: '邮件摘要', body: '阅读状态损坏，请查看原始摘要。' }];
}
