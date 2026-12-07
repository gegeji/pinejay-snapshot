import fs from 'node:fs/promises';
import { z } from 'zod';
import path from 'node:path';

import { gmail, type gmail_v1 } from '@googleapis/gmail';
import { OAuth2Client, type Credentials } from 'google-auth-library';
import { ImapFlow } from 'imapflow';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';

import { log } from '../../shared/log.js';
import { nextDelayMs } from '../../shared/util/backoff.js';
import { safeFetch } from '../../shared/util/safe-fetch.js';
import { safeJsonParse } from '../../shared/util/safe-json.js';
import { resolveHomePath, type EmailAccountConfig } from './config.js';
import type { EmailImportance, EmailItemInput } from './queries.js';

interface AccountCooldown {
  fails: number;
  nextRetryAt: number;
}
const accountCooldowns = new Map<string, AccountCooldown>();

const EMAIL_SOCKET_TIMEOUT_MS = 30_000;

export function _resetAccountCooldownsForTest(): void {
  accountCooldowns.clear();
}

export interface EmailFetchContext {
  storedProviderIds?: (account: string, ids: string[]) => Set<string>;
  reportIncomplete?: (account: string) => void;
  reportListing?: (account: string, listing: EmailListingStats) => void;
}

export interface ConfiguredEmailFetchOptions extends EmailFetchContext {
  runner?: EmailAccountRunner;
  sinceByAccount?: ReadonlyMap<string, Date>;
  onAccountResult?: (result: EmailAccountFetchResult) => void;
}

export interface EmailListingStats {
  listed: number;
  alreadyStored: number;
  deferred: number;
  failedMessages: number;
}

export interface EmailAccountFetchResult {
  account: string;
  type: EmailAccountConfig['type'];
  status: 'ok' | 'cooldown' | 'failed' | 'rate-limited';
  fetched: number;
  listed: number | null;
  alreadyStored: number | null;
  deferred: number;
  failedMessages: number;
  cooldownMs: number | null;
}

export type EmailAccountRunner = (
  account: EmailAccountConfig,
  since: Date,
  context?: EmailFetchContext,
) => Promise<EmailItemInput[]>;

export class EmailFetchRateLimitedError extends Error {
  constructor(
    readonly items: EmailItemInput[],
    readonly retryAfterMs: number | null,
    readonly original: unknown,
  ) {
    super('email provider rate limited the fetch');
    this.name = 'EmailFetchRateLimitedError';
  }
}

const GMAIL_MAX_BODIES_PER_FETCH = 80;

const googleOauthClient = z.looseObject({
  client_id: z.string(),
  client_secret: z.string(),
  redirect_uris: z.array(z.string()).optional(),
});

const googleOauthKeys = z.looseObject({ installed: googleOauthClient.optional(), web: googleOauthClient.optional() });

const optionalText = z.string().nullable().optional();
const googleCredentials: z.ZodType<Credentials> = z.looseObject({
  refresh_token: optionalText,
  expiry_date: z.number().nullable().optional(),
  access_token: optionalText,
  token_type: optionalText,
  id_token: optionalText,
  scope: z.string().optional(),
});

const tokenCache = z.looseObject({ access_token: optionalText, token: optionalText });

interface GraphMessagesPage {
  value?: OutlookGraphMessage[];
  '@odata.nextLink'?: string;
}

export async function fetchConfiguredEmails(
  accounts: EmailAccountConfig[],
  since: Date,
  opts: ConfiguredEmailFetchOptions = {},
): Promise<EmailItemInput[]> {
  const runner = opts.runner ?? fetchEmailAccount;
  const all: EmailItemInput[] = [];
  const now = Date.now();

  for (const account of accounts) {
    let listing: EmailListingStats | null = null;
    const context: EmailFetchContext = {
      storedProviderIds: opts.storedProviderIds,
      reportIncomplete: opts.reportIncomplete,
      reportListing: (_account, stats) => {
        listing = stats;
      },
    };
    const report = (status: EmailAccountFetchResult['status'], fetched: number, cooldownMs: number | null) => {
      if (status !== 'ok') opts.reportIncomplete?.(account.id);
      const found = listing as EmailListingStats | null;
      opts.onAccountResult?.({
        account: account.id,
        type: account.type,
        status,
        fetched,
        listed: found?.listed ?? null,
        alreadyStored: found?.alreadyStored ?? null,
        deferred: found?.deferred ?? 0,
        failedMessages: found?.failedMessages ?? 0,
        cooldownMs,
      });
    };

    const cooldown = accountCooldowns.get(account.id);
    if (cooldown && cooldown.nextRetryAt > now) {
      report('cooldown', 0, cooldown.nextRetryAt - now);
      continue;
    }

    try {
      const items = await runner(account, opts.sinceByAccount?.get(account.id) ?? since, context);
      all.push(...items);
      if (cooldown) accountCooldowns.delete(account.id);
      report('ok', items.length, null);
    } catch (err) {
      const fails = (cooldown?.fails ?? 0) + 1;
      const rateLimited = err instanceof EmailFetchRateLimitedError ? err : null;
      if (rateLimited) all.push(...rateLimited.items);
      const delay = Math.max(nextDelayMs(fails, { baseMs: 60_000 }), rateLimited?.retryAfterMs ?? 0);
      accountCooldowns.set(account.id, { fails, nextRetryAt: now + delay });
      report(rateLimited ? 'rate-limited' : 'failed', rateLimited?.items.length ?? 0, delay);
      log.warn('email: per-account fetch failed, entering cooldown', {
        account: account.id,
        accountType: account.type,
        fails,
        cooldownMs: delay,
        hint: rateLimited
          ? 'provider rate limit; mail fetched before it is kept, the rest is fetched after the cooldown'
          : account.type === 'gmail'
            ? 'Gmail-only cooldown likely = OAuth refresh_token revoked/rotated; re-run Gmail auth'
            : undefined,
        keptItems: rateLimited?.items.length,
        err: rateLimited ? rateLimited.original : err,
      });
      continue;
    }
  }

  return all.sort((a, b) => new Date(b.received_at).getTime() - new Date(a.received_at).getTime());
}

export async function fetchEmailAccount(
  account: EmailAccountConfig,
  since: Date,
  context: EmailFetchContext = {},
): Promise<EmailItemInput[]> {
  if (account.type === 'gmail') return fetchGmailAccount(account, since, context);
  if (account.type === 'outlook-graph') return fetchOutlookGraphAccount(account, since);
  if (account.type === 'outlook-oauth') return fetchOutlookOauthAccount(account, since);
  return fetchImapAccount(account, since);
}

export async function fetchGmailAccount(
  account: Extract<EmailAccountConfig, { type: 'gmail' }>,
  since: Date,
  context: EmailFetchContext = {},
): Promise<EmailItemInput[]> {
  const fetchedAt = new Date().toISOString();
  const credentialsDir = resolveHomePath(account.credentialsDir);
  const keys = await readJsonFile(path.join(credentialsDir, 'gcp-oauth.keys.json'), googleOauthKeys);
  const credentials = await readJsonFile(path.join(credentialsDir, 'credentials.json'), googleCredentials);
  const clientConfig = keys.installed ?? keys.web;

  if (!clientConfig) {
    throw new Error(`Gmail account ${account.id} is missing installed/web OAuth client config`);
  }

  const auth = new OAuth2Client(clientConfig.client_id, clientConfig.client_secret, clientConfig.redirect_uris?.[0]);
  auth.setCredentials(credentials);

  auth.on('tokens', (tokens) => {
    void persistGmailTokens(account, credentialsDir, credentials, tokens);
  });

  const client = gmail({
    version: 'v1',
    auth,
    timeout: EMAIL_SOCKET_TIMEOUT_MS,
  });
  const listedIds = await listGmailMessageIds(client, Math.floor(since.getTime() / 1000));
  const stored = context.storedProviderIds?.(account.id, listedIds) ?? new Set<string>();
  const missingIds = listedIds.filter((id) => !stored.has(id));
  const messageIds = missingIds.slice(0, GMAIL_MAX_BODIES_PER_FETCH);
  const items: EmailItemInput[] = [];
  let attempted = 0;
  let failedMessages = 0;
  if (messageIds.length < missingIds.length) context.reportIncomplete?.(account.id);
  if (listedIds.length > 0) {
    log.info('email: gmail fetch plan', {
      account: account.id,
      listed: listedIds.length,
      alreadyStored: listedIds.length - missingIds.length,
      downloading: messageIds.length,
      deferred: missingIds.length - messageIds.length,
    });
  }

  const reportListing = () =>
    context.reportListing?.(account.id, {
      listed: listedIds.length,
      alreadyStored: listedIds.length - missingIds.length,
      deferred: missingIds.length - attempted,
      failedMessages,
    });

  for (const id of messageIds) {
    try {
      const res = await client.users.messages.get(
        {
          userId: 'me',
          id,
          format: 'full',
        },
        { timeout: EMAIL_SOCKET_TIMEOUT_MS },
      );
      attempted += 1;
      const item = gmailMessageToEmailItem(account, res.data, fetchedAt);
      if (item) items.push({ ...item, provider_id: id });
    } catch (err) {
      if (isGmailRateLimit(err)) {
        reportListing();
        throw new EmailFetchRateLimitedError(items, gmailRetryAfterMs(err), err);
      }
      attempted += 1;
      failedMessages += 1;
      log.warn('email: gmail per-message fetch failed, skipping id', {
        account: account.id,
        messageId: id,
        err,
      });
    }
  }

  reportListing();
  return items;
}

async function persistGmailTokens(
  account: Extract<EmailAccountConfig, { type: 'gmail' }>,
  credentialsDir: string,
  existing: Credentials,
  refreshed: Credentials,
): Promise<void> {
  try {
    const merged: Credentials = {
      ...existing,
      ...refreshed,
      refresh_token: refreshed.refresh_token ?? existing.refresh_token,
    };
    const credentialsPath = path.join(credentialsDir, 'credentials.json');
    const tmpPath = `${credentialsPath}.tmp`;
    await fs.writeFile(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    await fs.rename(tmpPath, credentialsPath);
    log.info('email: persisted refreshed Gmail OAuth token', {
      account: account.id,
      rotatedRefreshToken: Boolean(refreshed.refresh_token),
    });
  } catch (err) {
    log.warn('email: failed to persist refreshed Gmail OAuth token', {
      account: account.id,
      err,
    });
  }
}

export async function fetchOutlookGraphAccount(
  account: Extract<EmailAccountConfig, { type: 'outlook-graph' }>,
  since: Date,
): Promise<EmailItemInput[]> {
  const token = await readAccessToken(account.tokenCachePath, 'Outlook Graph');
  const fetchedAt = new Date().toISOString();
  const firstPage = new URL(
    `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(account.user)}/mailFolders/inbox/messages`,
  );
  firstPage.searchParams.set('$top', '50');
  firstPage.searchParams.set('$orderby', 'receivedDateTime desc');
  firstPage.searchParams.set('$filter', `receivedDateTime ge ${since.toISOString()}`);
  firstPage.searchParams.set('$select', 'id,internetMessageId,from,subject,body,receivedDateTime,importance,isRead');

  const messages: OutlookGraphMessage[] = [];
  let url: string | null = firstPage.toString();
  while (url) {
    const res = await safeFetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });

    if (!res.ok) {
      throw new Error(`Outlook Graph fetch failed for ${account.id}: ${res.status} ${res.statusText}`);
    }

    const data = (await res.json()) as GraphMessagesPage;
    messages.push(...(data.value ?? []));
    url = data['@odata.nextLink'] ?? null;
  }

  return messages.map((message) => outlookGraphMessageToEmailItem(account, message, fetchedAt));
}

export async function fetchOutlookOauthAccount(
  account: Extract<EmailAccountConfig, { type: 'outlook-oauth' }>,
  since: Date,
): Promise<EmailItemInput[]> {
  const accessToken = await readAccessToken(account.tokenCachePath, 'Outlook IMAP OAuth');
  return fetchImapMailbox(account, since, {
    user: account.user,
    accessToken,
  });
}

export async function fetchImapAccount(
  account: Extract<EmailAccountConfig, { type: 'imap' }>,
  since: Date,
): Promise<EmailItemInput[]> {
  const pass = (await fs.readFile(resolveHomePath(account.passwordFile), 'utf8')).trim();
  return fetchImapMailbox(account, since, {
    user: account.user,
    pass,
  });
}

export function stripEmailHtml(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  );
}

interface GaxiosLikeError {
  status?: number;
  code?: number | string;
  errors?: Array<{ reason?: string }>;
  response?: {
    status?: number;
    headers?: unknown;
    data?: { error?: { errors?: Array<{ reason?: string }> } };
  };
}

const GMAIL_RATE_LIMIT_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

export function isGmailRateLimit(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as GaxiosLikeError;
  const status = e.response?.status ?? e.status ?? (typeof e.code === 'number' ? e.code : Number(e.code));
  if (status === 429) return true;
  if (status !== 403) return false;
  const reasons = [...(e.errors ?? []), ...(e.response?.data?.error?.errors ?? [])].map((x) => x.reason);
  return reasons.some((reason) => reason !== undefined && GMAIL_RATE_LIMIT_REASONS.has(reason));
}

function gmailRetryAfterMs(err: unknown): number | null {
  const headers = (err as GaxiosLikeError).response?.headers;
  let value: unknown;
  if (headers && typeof (headers as Headers).get === 'function') value = (headers as Headers).get('retry-after');
  else if (headers && typeof headers === 'object') value = (headers as Record<string, unknown>)['retry-after'];
  if (typeof value !== 'string' || value.trim() === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

async function listGmailMessageIds(client: gmail_v1.Gmail, afterEpochSeconds: number): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;

  do {
    const res = await client.users.messages.list({
      userId: 'me',
      q: `after:${afterEpochSeconds}`,
      maxResults: 100,
      pageToken,
    });

    for (const message of res.data.messages ?? []) {
      if (message.id) ids.push(message.id);
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  return ids;
}

export function gmailMessageToEmailItem(
  account: Extract<EmailAccountConfig, { type: 'gmail' }>,
  message: gmail_v1.Schema$Message,
  fetchedAt: string,
): EmailItemInput | null {
  const payload = message.payload;
  if (!payload) return null;

  const headers = gmailHeaders(payload.headers ?? []);
  const from = parseAddress(decodeMimeWords(headers.get('from') ?? ''));
  const body = extractGmailBody(payload) || message.snippet || '';
  const receivedAt = message.internalDate
    ? new Date(Number(message.internalDate)).toISOString()
    : parseHeaderDate(headers.get('date'), fetchedAt);
  const labels = new Set(message.labelIds ?? []);

  return {
    account: account.id,
    account_label: account.label,
    message_id: headers.get('message-id') ?? message.id ?? `${account.id}:${receivedAt}`,
    from_email: from.email,
    from_name: from.name,
    subject: decodeMimeWords(headers.get('subject') ?? ''),
    body,
    received_at: receivedAt,
    fetched_at: fetchedAt,
    importance: labels.has('IMPORTANT') ? 'high' : 'normal',
    starred: labels.has('STARRED'),
  };
}

function extractGmailBody(part: gmail_v1.Schema$MessagePart): string {
  const plain: string[] = [];
  const html: string[] = [];
  collectGmailBodyParts(part, plain, html);
  return normalizeBody(plain.join('\n\n')) || stripEmailHtml(html.join('\n\n'));
}

function collectGmailBodyParts(part: gmail_v1.Schema$MessagePart, plain: string[], html: string[]): void {
  const data = part.body?.data ? decodeGmailPartData(part) : '';
  if (data && part.mimeType === 'text/plain') {
    plain.push(data);
  } else if (data && part.mimeType === 'text/html') {
    html.push(data);
  }

  for (const child of part.parts ?? []) {
    collectGmailBodyParts(child, plain, html);
  }
}

async function fetchImapMailbox(
  account: Extract<EmailAccountConfig, { type: 'imap' | 'outlook-oauth' }>,
  since: Date,
  auth: { user: string; pass?: string; accessToken?: string },
): Promise<EmailItemInput[]> {
  const client = new ImapFlow({
    host: account.host,
    port: account.port,
    secure: account.type === 'imap' ? account.tls : true,
    auth,
    logger: false,
    connectionTimeout: EMAIL_SOCKET_TIMEOUT_MS,
    greetingTimeout: EMAIL_SOCKET_TIMEOUT_MS,
    socketTimeout: EMAIL_SOCKET_TIMEOUT_MS,
  });

  client.on('error', (err) => {
    log.warn('email: imap client error (non-fatal, contained to email lane)', {
      account: account.id,
      err: err instanceof Error ? err.message : String(err),
    });
  });

  await client.connect();
  try {
    await client.mailboxOpen('INBOX', { readOnly: true });
    const uids = await client.search({ since }, { uid: true });
    if (!uids || uids.length === 0) return [];

    const fetchedAt = new Date().toISOString();
    const items: EmailItemInput[] = [];
    for await (const message of client.fetch(uids, { source: true, flags: true, internalDate: true }, { uid: true })) {
      if (!message.source || !imapMessageIsSince(message, since)) continue;
      const parsed = await simpleParser(message.source);
      items.push(parsedMailToEmailItem(account, parsed, message, fetchedAt));
    }

    return items;
  } finally {
    await client.logout().catch(() => undefined);
  }
}

export function imapMessageIsSince(message: { internalDate?: Date | string }, since: Date): boolean {
  const cutoff = since.getTime();
  const internalDate = coerceDate(message.internalDate);
  return !internalDate || internalDate.getTime() >= cutoff;
}

function parsedMailToEmailItem(
  account: Extract<EmailAccountConfig, { type: 'imap' | 'outlook-oauth' }>,
  parsed: ParsedMail,
  message: { uid: number; flags?: Set<string>; internalDate?: Date | string },
  fetchedAt: string,
): EmailItemInput {
  const from = firstAddress(parsed.from);
  const body = normalizeBody(parsed.text ?? '') || (typeof parsed.html === 'string' ? stripEmailHtml(parsed.html) : '');
  const receivedAt = parsed.date ?? coerceDate(message.internalDate) ?? new Date(fetchedAt);
  const priority = parsed.headers.get('priority');

  return {
    account: account.id,
    account_label: account.label,
    message_id: parsed.messageId ?? `${account.id}:${message.uid}`,
    from_email: from.email,
    from_name: from.name,
    subject: parsed.subject ?? '',
    body,
    received_at: receivedAt.toISOString(),
    fetched_at: fetchedAt,
    importance: priority === 'high' || priority === 'low' ? priority : 'normal',
    starred: message.flags?.has('\\Flagged') ?? false,
  };
}

interface OutlookGraphMessage {
  id?: string;
  internetMessageId?: string;
  from?: {
    emailAddress?: {
      address?: string;
      name?: string;
    };
  };
  subject?: string;
  body?: {
    contentType?: string;
    content?: string;
  };
  receivedDateTime?: string;
  importance?: string;
}

function outlookGraphMessageToEmailItem(
  account: Extract<EmailAccountConfig, { type: 'outlook-graph' }>,
  message: OutlookGraphMessage,
  fetchedAt: string,
): EmailItemInput {
  const bodyContent = message.body?.content ?? '';
  const body =
    message.body?.contentType?.toLowerCase() === 'html' ? stripEmailHtml(bodyContent) : normalizeBody(bodyContent);
  const importance = normalizeImportance(message.importance);

  return {
    account: account.id,
    account_label: account.label,
    message_id: message.internetMessageId ?? message.id ?? `${account.id}:${message.receivedDateTime ?? fetchedAt}`,
    from_email: message.from?.emailAddress?.address ?? '',
    from_name: message.from?.emailAddress?.name ?? null,
    subject: message.subject ?? '',
    body,
    received_at: message.receivedDateTime ? new Date(message.receivedDateTime).toISOString() : fetchedAt,
    fetched_at: fetchedAt,
    importance,
    starred: false,
  };
}

async function readAccessToken(tokenCachePath: string, provider: string): Promise<string> {
  const cache = await readJsonFile(resolveHomePath(tokenCachePath), tokenCache);
  const token = cache.access_token ?? cache.token;

  if (!token) {
    throw new Error(
      `${provider} token cache is missing access_token; interactive OAuth refresh is not implemented in the email fetcher`,
    );
  }

  return token;
}

async function readJsonFile<Schema extends z.ZodType>(filePath: string, schema: Schema): Promise<z.output<Schema>> {
  const parsed = safeJsonParse(await fs.readFile(filePath, 'utf8'));
  if (parsed.err) throw new Error(`${path.basename(filePath)} is not valid JSON`);
  const decoded = schema.safeParse(parsed.value);
  if (decoded.success) return decoded.data;
  const fields = decoded.error.issues
    .map((issue) => `${issue.path.join('.') || '(file)'}: ${issue.message}`)
    .join('; ');
  throw new Error(`${path.basename(filePath)} does not have the expected fields: ${fields}`);
}

function gmailHeaders(headers: gmail_v1.Schema$MessagePartHeader[]): Map<string, string> {
  const normalized = new Map<string, string>();
  for (const header of headers) {
    if (header.name && header.value) {
      normalized.set(header.name.toLowerCase(), header.value);
    }
  }
  return normalized;
}

function parseAddress(value: string): { email: string; name: string | null } {
  const angle = value.match(/^(.*?)<([^>]+)>$/);
  if (angle) {
    return {
      name: cleanAddressName(angle[1] ?? ''),
      email: (angle[2] ?? '').trim(),
    };
  }

  return {
    name: null,
    email: value.trim(),
  };
}

function firstAddress(address: AddressObject | undefined): { email: string; name: string | null } {
  const first = address?.value[0];
  return {
    email: first?.address ?? '',
    name: first?.name || null,
  };
}

function cleanAddressName(value: string): string | null {
  const cleaned = value.trim().replace(/^"|"$/g, '');
  return cleaned || null;
}

function parseHeaderDate(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const time = Date.parse(value);
  return Number.isNaN(time) ? fallback : new Date(time).toISOString();
}

function decodeBytes(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

function decodeGmailPartData(part: gmail_v1.Schema$MessagePart): string {
  const value = part.body?.data;
  if (!value) return '';
  const bytes = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const charset = gmailPartCharset(part);

  return decodeBytes(bytes, charset);
}

function gmailPartCharset(part: gmail_v1.Schema$MessagePart): string {
  const contentType = part.headers?.find((header) => header.name?.toLowerCase() === 'content-type')?.value ?? '';
  const match = /charset=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  return match?.[1] ?? match?.[2] ?? 'utf-8';
}

function decodeMimeWords(value: string): string {
  return value.replace(
    /=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g,
    (_match, charset: string, encoding: string, encoded: string) => {
      const bytes =
        encoding.toLowerCase() === 'b'
          ? Buffer.from(encoded, 'base64')
          : Buffer.from(
              encoded
                .replace(/_/g, ' ')
                .replace(/=([0-9a-f]{2})/gi, (_hexMatch: string, hex: string) =>
                  String.fromCharCode(Number.parseInt(hex, 16)),
                ),
              'binary',
            );

      return decodeBytes(bytes, charset);
    },
  );
}

function normalizeBody(value: string): string {
  return value
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeImportance(value: string | undefined): EmailImportance {
  if (value === 'high' || value === 'low') return value;
  return 'normal';
}

function coerceDate(value: Date | string | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time);
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 10)));
}
