import type Database from 'better-sqlite3';

import { EMAIL_GATE_BODY_CHARS } from './gate.js';
import { EMAIL_GATE_MAX_ATTEMPTS } from './gate-runner.js';
import type { EmailGateRecord } from './gate-store.js';

export const EMAIL_SEARCH_DEFAULT_LIMIT = 10;
export const EMAIL_SEARCH_MAX_LIMIT = 30;
export const EMAIL_MESSAGE_PAGE_CHARS = 12000;
const SNIPPET_CHARS = 200;
const MAX_FILTER_CHARS = 200;
const MAX_QUERY_TERMS = 8;
const MAX_OFFSET = 100_000;

export interface EmailSearchInput {
  query?: string;
  from?: string;
  account?: string;
  sinceUtc?: string;
  untilUtc?: string;
  limit: number;
  offset: number;
}

export interface EmailSearchHit {
  id: number;
  account: string;
  account_label: string;
  from_name: string | null;
  from_email: string;
  subject: string;
  received_at: string;
  snippet: string;
  body_length: number;
  disposition: string | null;
}

export interface EmailSearchResult {
  total: number;
  offset: number;
  limit: number;
  next_offset: number | null;
  items: EmailSearchHit[];
}

export interface EmailMessagePage {
  email: Omit<EmailSearchHit, 'snippet' | 'body_length'>;
  body: string;
  offset: number;
  next_offset: number | null;
  total_length: number;
}

function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function searchEmails(db: Database.Database, input: EmailSearchInput): EmailSearchResult {
  const where: string[] = [];
  const params: unknown[] = [];
  const terms = (input.query ?? '').split(/\s+/).filter(Boolean).slice(0, MAX_QUERY_TERMS);
  for (const term of terms) {
    where.push(
      `(subject LIKE ? ESCAPE '\\' OR coalesce(from_name, '') LIKE ? ESCAPE '\\' OR from_email LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')`,
    );
    const pattern = likePattern(term);
    params.push(pattern, pattern, pattern, pattern);
  }
  if (input.from) {
    where.push(`(coalesce(from_name, '') LIKE ? ESCAPE '\\' OR from_email LIKE ? ESCAPE '\\')`);
    const pattern = likePattern(input.from);
    params.push(pattern, pattern);
  }
  if (input.account) {
    where.push('(account = ? OR account_label = ?)');
    params.push(input.account, input.account);
  }
  if (input.sinceUtc) {
    where.push('datetime(received_at) >= datetime(?)');
    params.push(input.sinceUtc);
  }
  if (input.untilUtc) {
    where.push('datetime(received_at) < datetime(?)');
    params.push(input.untilUtc);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM email_items ${clause}`).get(...params) as { n: number }).n;
  const rows = db
    .prepare(
      `
        SELECT id, account, account_label, from_name, from_email, subject, received_at, disposition,
               substr(body, 1, ${SNIPPET_CHARS * 4}) AS head, length(body) AS body_length
        FROM email_items
        ${clause}
        ORDER BY datetime(received_at) DESC, id DESC
        LIMIT ? OFFSET ?
      `,
    )
    .all(...params, input.limit, input.offset) as Array<Omit<EmailSearchHit, 'snippet'> & { head: string }>;
  const items = rows.map(({ head, ...row }) => ({ ...row, snippet: collapse(head).slice(0, SNIPPET_CHARS) }));
  const next = input.offset + items.length;
  return {
    total,
    offset: input.offset,
    limit: input.limit,
    next_offset: next < total ? next : null,
    items,
  };
}

export function readEmailPage(db: Database.Database, id: number, offset: number): EmailMessagePage | null {
  const row = db
    .prepare(
      `
        SELECT id, account, account_label, from_name, from_email, subject, received_at, disposition, body
        FROM email_items
        WHERE id = ?
      `,
    )
    .get(id) as (EmailMessagePage['email'] & { body: string }) | undefined;
  if (!row) return null;
  const { body, ...email } = row;
  const end = offset + EMAIL_MESSAGE_PAGE_CHARS;
  return {
    email,
    body: body.slice(offset, end),
    offset,
    next_offset: body.length > end ? end : null,
    total_length: body.length,
  };
}

export type EntryEmailScreen = 'normal' | 'suspicious' | 'unscreened';

export type EntryBodyWithheld = 'suspicious' | 'unscreened' | 'bodies-off' | 'unscreened-tail';

export interface EntryEmailFields {
  category: string | null;
  deadlines: readonly string[];
  user_action: string | null;
}

export type EntryEmailHeader = Omit<EmailSearchHit, 'snippet' | 'body_length'>;

export type EntryEmailSearchHit =
  | (EmailSearchHit & { screen: 'normal' })
  | (EntryEmailHeader & { screen: EntryEmailScreen; fields?: EntryEmailFields });

export interface EntryEmailSearchResult extends Omit<EmailSearchResult, 'items'> {
  items: EntryEmailSearchHit[];
}

export type EntryEmailMessage =
  | (EmailMessagePage & { screen: 'normal'; rest_unscreened?: true })
  | {
      email: EntryEmailHeader;
      screen: EntryEmailScreen;
      withheld: EntryBodyWithheld;
      fields?: EntryEmailFields;
      body: null;
    };

export function entryEmailScreen(record: EmailGateRecord | undefined): EntryEmailScreen {
  if (record?.verdict === 'normal') return 'normal';
  if (record?.verdict === 'suspicious') return 'suspicious';
  return 'unscreened';
}

export const DIGEST_SCREEN_WAIT_MS = 6 * 60 * 60 * 1000;

export type DigestScreen = EntryEmailScreen | 'waiting';

export function digestScreen(record: EmailGateRecord | undefined, receivedAt: string, now: Date): DigestScreen {
  const screen = entryEmailScreen(record);
  if (screen !== 'unscreened') return screen;
  if (record && record.attempts >= EMAIL_GATE_MAX_ATTEMPTS) return 'unscreened';
  return Date.parse(receivedAt) <= now.getTime() - DIGEST_SCREEN_WAIT_MS ? 'unscreened' : 'waiting';
}

function entryFields(record: EmailGateRecord): EntryEmailFields {
  return { category: record.category, deadlines: record.deadlines, user_action: record.userAction };
}

export function searchResultForEntry(
  result: EmailSearchResult,
  records: ReadonlyMap<number, EmailGateRecord>,
  bodies: boolean,
): EntryEmailSearchResult {
  return {
    ...result,
    items: result.items.map((hit): EntryEmailSearchHit => {
      const record = records.get(hit.id);
      const screen = entryEmailScreen(record);
      if (screen === 'normal' && bodies) return { ...hit, screen };
      const { snippet: _snippet, body_length: _length, ...header } = hit;
      return screen === 'normal' && record ? { ...header, screen, fields: entryFields(record) } : { ...header, screen };
    }),
  };
}

function readEmailHeader(db: Database.Database, id: number): EntryEmailHeader | null {
  const row = db
    .prepare(
      `
        SELECT id, account, account_label, from_name, from_email, subject, received_at, disposition
        FROM email_items
        WHERE id = ?
      `,
    )
    .get(id) as EntryEmailHeader | undefined;
  return row ?? null;
}

export function readEmailForEntry(
  db: Database.Database,
  id: number,
  offset: number,
  record: EmailGateRecord | undefined,
  bodies: boolean,
): EntryEmailMessage | null {
  const screen = entryEmailScreen(record);
  if (screen === 'normal' && bodies && offset < EMAIL_GATE_BODY_CHARS) {
    const page = readEmailPage(db, id, offset);
    if (!page) return null;
    const end = page.offset + page.body.length;
    if (end <= EMAIL_GATE_BODY_CHARS) return { ...page, screen };
    return {
      ...page,
      body: page.body.slice(0, EMAIL_GATE_BODY_CHARS - page.offset),
      next_offset: null,
      screen,
      rest_unscreened: true,
    };
  }
  const email = readEmailHeader(db, id);
  if (!email) return null;
  if (screen === 'normal' && record) {
    if (bodies) return { email, screen, withheld: 'unscreened-tail', body: null };
    return { email, screen, withheld: 'bodies-off', fields: entryFields(record), body: null };
  }
  return { email, screen, withheld: screen === 'suspicious' ? 'suspicious' : 'unscreened', body: null };
}

function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - utcMs;
}

export function localDateStartUtc(date: string, timeZone: string): string {
  const [year, month, day] = date.split('-').map(Number);
  const wall = Date.UTC(year, month - 1, day);
  const first = wall - zoneOffsetMs(wall, timeZone);
  return new Date(wall - zoneOffsetMs(first, timeZone)).toISOString();
}

function validCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function nextDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

function boundUtc(value: string, kind: 'since' | 'until', timeZone: string): string | null {
  if (validCalendarDate(value)) return localDateStartUtc(kind === 'until' ? nextDate(value) : value, timeZone);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function boundedInt(raw: string | null, fallback: number, min: number, max: number): number | null {
  if (raw === null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

function optionalText(raw: string | null): string | undefined | null {
  if (raw === null) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  return value.length <= MAX_FILTER_CHARS ? value : null;
}

export function parseEmailSearch(params: URLSearchParams, timeZone: string): EmailSearchInput | string {
  const query = optionalText(params.get('q'));
  const from = optionalText(params.get('from'));
  const account = optionalText(params.get('account'));
  if (query === null || from === null || account === null)
    return `q, from and account are at most ${MAX_FILTER_CHARS} characters`;
  const limit = boundedInt(params.get('limit'), EMAIL_SEARCH_DEFAULT_LIMIT, 1, EMAIL_SEARCH_MAX_LIMIT);
  if (limit === null) return `limit must be an integer from 1 to ${EMAIL_SEARCH_MAX_LIMIT}`;
  const offset = boundedInt(params.get('offset'), 0, 0, MAX_OFFSET);
  if (offset === null) return 'offset must be a non-negative integer';
  const input: EmailSearchInput = { limit, offset };
  if (query) input.query = query;
  if (from) input.from = from;
  if (account) input.account = account;
  for (const kind of ['since', 'until'] as const) {
    const raw = params.get(kind)?.trim();
    if (!raw) continue;
    const utc = boundUtc(raw, kind, timeZone);
    if (!utc) return `${kind} must be a date (YYYY-MM-DD) or an ISO time with an offset`;
    if (kind === 'since') input.sinceUtc = utc;
    else input.untilUtc = utc;
  }
  return input;
}

export function parseEmailMessage(params: URLSearchParams): { id: number; offset: number } | string {
  const id = Number(params.get('id'));
  if (!Number.isSafeInteger(id) || id < 1) return 'id must be one positive integer';
  const offset = boundedInt(params.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
  if (offset === null) return 'offset must be a non-negative integer';
  return { id, offset };
}
