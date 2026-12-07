import fs from 'node:fs';
import path from 'node:path';

import { noticeCopy } from '../../../shared/notifications/notice-copy.js';
import { renderPlainNotice, type NoticeContent, type PlainNotice } from '../../../shared/notifications/plain-notice.js';
import { log } from '../../../shared/log.js';
import { createNonOverlappingPeriodicTask } from '../../../shared/runtime/non-overlapping-periodic-task.js';
import { resolveChronicleRouting } from '../bootstrap.js';
import { getReadonlyDb } from '../db/connection.js';
import { CHRONICLE_AGENT_GROUP_ID } from '../db/access-policy.js';
import { chronicleConfig, chronicleHost } from '../host.js';
import { createDropboxSource, DraftSourceAuthError } from './dropbox.js';
import { DraftLibraryReader, draftItems, type DraftItem, type DraftLibrary } from './library.js';
import { DraftSourceFormatError } from './purewriter-sync.js';

const copy = noticeCopy.draftCard;
const TICK_MS = 60_000;
export const DRAFT_QUIET_MS = 2 * 60_000;
export const DRAFTS_PAGE_PATH = '/runtime/m/chronicle/drafts';
const PASTE_PAGE_PATH = '/runtime/m/chronicle/drafts/paste';

export interface DraftCardState {
  folderId: string | null;
  card: {
    messageId: string;
    startedAt: number;
    keys: string[];
    signature: string;
    edits: number;
    finished?: boolean;
  } | null;
  failure: string | null;
  failingSince: number | null;
  failedLastAt: number | null;
}

const EMPTY_STATE: DraftCardState = {
  folderId: null,
  card: null,
  failure: null,
  failingSince: null,
  failedLastAt: null,
};

function statePath(sessionId: string): string {
  return path.join(chronicleHost().state.dir(CHRONICLE_AGENT_GROUP_ID, '_drafts'), `${sessionId}-card.json`);
}

function loadState(file: string): DraftCardState {
  try {
    return { ...EMPTY_STATE, ...(JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DraftCardState>) };
  } catch {
    return { ...EMPTY_STATE };
  }
}

function saveState(file: string, state: DraftCardState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function clock(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone }).format(ms);
}

function whenLabel(ms: number): string {
  const zone = timeZone();
  const day = (at: number) => monthDay(at, zone);
  return `${day(ms) === day(Date.now()) ? '今天' : day(ms)} ${clock(ms, zone)}`;
}

function monthDay(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', timeZone }).formatToParts(ms);
  const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${pick('month')} 月 ${pick('day')} 日`;
}

export function draftLabel(item: Pick<DraftItem, 'title' | 'firstLine' | 'createdAt'>, timeZone: string): string {
  if (item.title) return item.title.length > 40 ? `${item.title.slice(0, 40)}…` : item.title;
  const first = item.firstLine.length > 16 ? `${item.firstLine.slice(0, 16)}…` : item.firstLine;
  return `${monthDay(item.createdAt, timeZone)}，${first}`;
}

function itemLines(item: DraftItem, numbered: number | null, timeZone: string): string[] {
  const label = draftLabel(item, timeZone);
  const time = clock(item.updatedAt, timeZone);
  const head =
    item.status === 'new'
      ? copy.newLine(label)
      : item.status === 'changed'
        ? copy.changedLine(label)
        : copy.conflictLine(label);
  const detail =
    item.status === 'changed'
      ? copy.changedDetail(item.changeCount, time)
      : copy.newDetail(item.chars.toLocaleString('en-US'), time);
  return [numbered === null ? head : `${numbered}. ${head}`, detail, copy.ending(item.ending)];
}

const CARD_ITEMS = 5;

export function pendingCard(
  items: readonly DraftItem[],
  book: string,
  opts: { reduced: boolean; pageUrl: string | null; timeZone: string },
): PlainNotice {
  const numbered = items.length > 1;
  return {
    headline: opts.reduced ? copy.remaining(book, items.length) : copy.pending(book, items.length),
    body: [
      ...items
        .slice(0, CARD_ITEMS)
        .flatMap((item, index) => itemLines(item, numbered ? index + 1 : null, opts.timeZone)),
      ...(items.length > CARD_ITEMS ? [copy.more(items.length - CARD_ITEMS)] : []),
    ],
    buttons: [[{ text: copy.open, url: opts.pageUrl ?? undefined }]],
  };
}

export function draftSignature(items: readonly DraftItem[]): string {
  return items.map((i) => `${i.documentKey}:${i.contentSha256}`).join('|');
}

export type DraftFailure = 'format' | 'auth' | 'unavailable';

export const DRAFT_UNAVAILABLE_MS = 30 * 60_000;
const DRAFT_FAILURE_GAP_MS = 10 * 60_000;

export function classifyDraftFailure(err: unknown): DraftFailure | null {
  if (err instanceof DraftSourceFormatError) return 'format';
  if (err instanceof DraftSourceAuthError) return 'auth';
  return null;
}

interface WatcherRuntime {
  reader: DraftLibraryReader;
  bookName: string;
}

let runtime: WatcherRuntime | null | undefined;
let stateFile = '';
let state: DraftCardState = { ...EMPTY_STATE };

function setting(key: string): string | undefined {
  return chronicleConfig.get().settings.get(key)?.trim() || undefined;
}

function timeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function panelUrl(pagePath: string): string | null {
  const origin = chronicleConfig.get().install.runtimeBoard.publicOrigin.trim().replace(/\/+$/, '');
  return origin ? `${origin}${pagePath}` : null;
}

function configuredRuntime(): WatcherRuntime | null {
  if (runtime !== undefined) return runtime;
  const appKey = setting('CHRONICLE_DROPBOX_APP_KEY');
  const appSecret = setting('CHRONICLE_DROPBOX_APP_SECRET');
  const refreshToken = setting('CHRONICLE_DROPBOX_REFRESH_TOKEN');
  if (!appKey || !appSecret || !refreshToken) {
    runtime = null;
    return null;
  }
  const bookName = setting('CHRONICLE_DRAFT_BOOK') ?? '日记';
  const source = createDropboxSource({
    appKey,
    appSecret,
    refreshToken,
    root: setting('CHRONICLE_DROPBOX_SYNC_ROOT') ?? '/Apps/PureWriter/Sync',
  });
  const reader = new DraftLibraryReader(
    source,
    () => ({ folderId: state.folderId, bookName }),
    (folderId) => {
      state.folderId = folderId;
      saveState(stateFile, state);
    },
  );
  runtime = { reader, bookName };
  return runtime;
}

export function draftBookName(): string {
  return setting('CHRONICLE_DRAFT_BOOK') ?? '日记';
}

export function draftSourceConfigured(): boolean {
  ensureState();
  return configuredRuntime() !== null;
}

function ensureState(): ReturnType<typeof resolveChronicleRouting> {
  const routing = resolveChronicleRouting();
  if (routing && !stateFile) {
    stateFile = statePath(routing.sessionId);
    state = loadState(stateFile);
  }
  return routing;
}

export async function readDraftLibrary(): Promise<DraftLibrary | null> {
  ensureState();
  const active = configuredRuntime();
  return active ? active.reader.read() : null;
}

function send(content: NoticeContent | Record<string, unknown>, id: string, edit?: string | null): void {
  const routing = ensureState();
  if (!routing) return;
  chronicleHost().messages.send(CHRONICLE_AGENT_GROUP_ID, routing.sessionId, {
    id,
    kind: 'chat',
    platformId: routing.platformId,
    channelType: routing.channelType,
    threadId: routing.threadId,
    content: JSON.stringify({ ...content, silent: true, ...(edit ? { operation: 'edit', messageId: edit } : {}) }),
  });
}

function cardMessageId(card: NonNullable<DraftCardState['card']>): string | null {
  const routing = ensureState();
  if (!routing) return null;
  const [receipt] = chronicleHost().messages.receipt(CHRONICLE_AGENT_GROUP_ID, routing.sessionId, [card.messageId]);
  return receipt?.status === 'delivered' ? (receipt.platformMessageId ?? null) : null;
}

function forgetCancelledCard(): void {
  const card = state.card;
  const routing = ensureState();
  if (!card || !routing) return;
  const [receipt] = chronicleHost().messages.receipt(CHRONICLE_AGENT_GROUP_ID, routing.sessionId, [card.messageId]);
  if (receipt?.status === 'cancelled') {
    state.card = null;
    saveState(stateFile, state);
  }
}

function removeCard(): boolean {
  const card = state.card;
  const routing = ensureState();
  if (!card) return true;
  if (!routing) return false;
  const platformMessageId = cardMessageId(card);
  if (platformMessageId) {
    send({ operation: 'delete', messageId: platformMessageId, text: copy.replaced }, `${card.messageId}:delete`);
  } else if (
    chronicleHost().messages.cancel(
      CHRONICLE_AGENT_GROUP_ID,
      routing.sessionId,
      card.messageId,
      'replaced by a newer card',
    ) !== 'cancelled'
  ) {
    return false;
  }
  state.card = null;
  saveState(stateFile, state);
  return true;
}

function replaceCard(items: readonly DraftItem[], book: string): void {
  const previous = state.card && !state.card.finished ? state.card : null;
  if (!removeCard()) return;
  openNewCard(items, book, previous);
}

function openNewCard(items: readonly DraftItem[], book: string, previous: DraftCardState['card']): void {
  const signature = draftSignature(items);
  const now = Date.now();
  const startedAt = previous?.startedAt ?? now;
  const messageId = `chronicle-draft-card-${now}`;
  send(
    renderPlainNotice(
      pendingCard(items, book, { reduced: false, pageUrl: panelUrl(DRAFTS_PAGE_PATH), timeZone: timeZone() }),
    ),
    messageId,
  );
  const keys = [...new Set([...(previous?.keys ?? []), ...items.map((i) => i.documentKey)])];
  state.card = { messageId, startedAt, keys, signature, edits: 0 };
  state.failure = null;
  saveState(stateFile, state);
}

function editCard(notice: PlainNotice): boolean {
  const card = state.card;
  if (!card) return false;
  const platformMessageId = cardMessageId(card);
  if (!platformMessageId) return false;
  card.edits += 1;
  send(renderPlainNotice(notice), `${card.messageId}:edit:${card.edits}`, platformMessageId);
  return true;
}

function finishCounts(keys: readonly string[], since: number): { submitted: number; skipped: number } {
  const db = getReadonlyDb();
  const sinceIso = new Date(since).toISOString();
  let submitted = 0;
  let skipped = 0;
  for (const key of keys) {
    const committed = db
      .prepare('SELECT 1 FROM draft_versions WHERE document_key = ? AND committed_at >= ? LIMIT 1')
      .get(key, sinceIso);
    if (committed) submitted += 1;
    else if (db.prepare('SELECT 1 FROM draft_skips WHERE document_key = ?').get(key)) skipped += 1;
  }
  return { submitted, skipped };
}

const FAILURE_BODY: Record<DraftFailure, string> = {
  format: copy.failedFormat,
  auth: copy.failedAuth,
  unavailable: copy.failedUnavailable,
};

function reportFailure(err: unknown, book: string): void {
  let kind = classifyDraftFailure(err);
  if (!kind) {
    const now = Date.now();
    if (state.failingSince === null || state.failedLastAt === null || now - state.failedLastAt > DRAFT_FAILURE_GAP_MS) {
      state.failingSince = now;
    }
    state.failedLastAt = now;
    saveState(stateFile, state);
    if (Date.now() - state.failingSince < DRAFT_UNAVAILABLE_MS) {
      log.warn('draft source read failed; next tick retries', { err });
      return;
    }
    kind = 'unavailable';
  }
  if (state.failure === kind) return;
  log.warn('draft source cannot be read', { kind, err });
  send(
    renderPlainNotice({
      headline: copy.failed(book),
      body: [FAILURE_BODY[kind]],
      buttons: [[{ text: copy.failedOpen, url: panelUrl(PASTE_PAGE_PATH) ?? undefined }]],
    }),
    `chronicle-draft-failed-${kind}-${Date.now()}`,
  );
  state.failure = kind;
  saveState(stateFile, state);
}

export async function draftWatcherTick(
  force = false,
): Promise<{ items: DraftItem[]; latestUpdate: number | null } | null> {
  const routing = ensureState();
  const active = configuredRuntime();
  if (!routing || !active) return null;
  let library: DraftLibrary;
  try {
    library = await active.reader.read();
  } catch (err) {
    reportFailure(err, active.bookName);
    throw err;
  }
  if (state.failure || state.failingSince) {
    state.failure = null;
    state.failingSince = null;
    state.failedLastAt = null;
    saveState(stateFile, state);
  }
  const items = draftItems(getReadonlyDb(), library.articles).filter((i) => !i.skipped);
  const latestUpdate = library.articles.length ? Math.max(...library.articles.map((a) => a.updateTime)) : null;
  const signature = draftSignature(items);
  forgetCancelledCard();
  const card = state.card && !state.card.finished ? state.card : null;

  if (items.length === 0) {
    if (card) {
      const counts = finishCounts(card.keys, card.startedAt);
      if (
        editCard({ headline: copy.done(active.bookName), body: [copy.doneCounts(counts.submitted, counts.skipped)] })
      ) {
        card.finished = true;
        saveState(stateFile, state);
      }
    }
    return { items, latestUpdate };
  }

  const quiet = Date.now() - Math.max(...items.map((i) => i.updatedAt)) >= DRAFT_QUIET_MS;
  if (force) {
    replaceCard(items, active.bookName);
  } else if (!card) {
    if (quiet) replaceCard(items, active.bookName);
  } else if (card.signature !== signature && quiet) {
    const shown = new Set(card.signature.split('|'));
    const reduced = signature.split('|').every((entry) => shown.has(entry));
    const notice = pendingCard(items, active.bookName, {
      reduced,
      pageUrl: panelUrl(DRAFTS_PAGE_PATH),
      timeZone: timeZone(),
    });
    if (reduced && editCard(notice)) {
      card.signature = signature;
      saveState(stateFile, state);
    } else {
      replaceCard(items, active.bookName);
    }
  }
  return { items, latestUpdate };
}

export async function draftsCommand(ctx: { reply(text: string, idPrefix: string): void }): Promise<void> {
  if (!draftSourceConfigured()) {
    ctx.reply(copy.notConfigured, 'chronicle-drafts');
    return;
  }
  const book = draftBookName();
  const reported = state.failure;
  try {
    const result = await draftWatcherTick(true);
    if (!result || result.items.length > 0) return;
    const latest = result.latestUpdate;
    ctx.reply(
      `${copy.empty(book)}\n${latest === null ? copy.emptyNothing : copy.emptyLatest(whenLabel(latest))}`,
      'chronicle-drafts',
    );
  } catch {
    if (state.failure && state.failure !== reported) return;
    const body = state.failure ? FAILURE_BODY[state.failure as DraftFailure] : copy.failedUnavailable;
    ctx.reply(`${copy.failed(book)}\n${body}`, 'chronicle-drafts');
  }
}

export function _resetDraftWatcherForTest(): void {
  runtime = undefined;
  stateFile = '';
  state = { ...EMPTY_STATE };
}

let task: ReturnType<typeof createNonOverlappingPeriodicTask> | null = null;

export function startDraftWatcher(): void {
  if (task && !task.isStopped()) return;
  if (!draftSourceConfigured()) {
    log.info('draft watcher idle: Dropbox is not configured');
    return;
  }
  task = createNonOverlappingPeriodicTask({
    intervalMs: TICK_MS,
    runImmediately: true,
    unrefTimer: true,
    tick: async () => {
      try {
        await draftWatcherTick();
      } catch {}
    },
  });
  task.start();
}

export function stopDraftWatcher(): Promise<void> {
  return task?.stop() ?? Promise.resolve();
}
