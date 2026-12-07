import fs from 'fs';
import path from 'path';

import type { PreviewContent, PreviewResult, PreviewTool } from '../../shared/channels/adapter.js';
import { getDeliveryAdapter, type ChannelDeliveryAdapter } from '../delivery/delivery-adapter.js';
import { log } from '../../shared/log.js';
import { getMessagingGroup } from '../../shared/db/messaging-groups.js';
import { sessionDir } from '../session/session-manager.js';

export const PREVIEW_STATE_FILE = '.preview-state.json';
export const PREVIEW_FIRST_DELAY_MS = 10000;
export const PREVIEW_CHANGE_INTERVAL_MS = 30000;
export const PREVIEW_CHAT_BUDGET = 12;
export const PREVIEW_CHAT_BUDGET_WINDOW_MS = 60000;
export const PREVIEW_CLOSE_GRACE_MS = 20000;
export const PREVIEW_MAX_RETRY_AFTER_MS = 30000;
export const PREVIEW_MAX_FAILURES = 3;
export const PREVIEW_REQUEST_TIMEOUT_MS = 5000;
const PREVIEW_TICK_MS = 1000;

interface PreviewDestination {
  channelType: string;
  platformId: string;
  threadId: string | null;
}

interface PreviewFileState {
  turnId: string;
  seq: number;
  phase: 'working' | 'done';
  destination: { channelType: string; platformId: string; threadId: string | null };
  tools: PreviewTool[];
}

interface ChatState {
  sends: number[];
  pausedUntil: number;
}

interface TurnRecord {
  turnId: string;
  firstSeenAt: number;
  lastSeq: number;
  latest: PreviewFileState;
  nextSendAt: number;
  lastSentAt: number;
  pausedUntil: number;
  failures: number;
  sealed: boolean;
  abandoned: boolean;
  shown: boolean;
  inflight: Promise<unknown> | null;
  target: PreviewDestination | null;
}

export interface PreviewSessionRef {
  id: string;
  agent_group_id: string;
  messaging_group_id?: string | null;
  thread_id?: string | null;
}

export interface PreviewPresenterDeps {
  listSessions: () => PreviewSessionRef[];
  readState?: (session: PreviewSessionRef) => PreviewFileState | null;
  adapter?: () => ChannelDeliveryAdapter | null;
  now?: () => number;
  resolveTarget?: (session: PreviewSessionRef) => PreviewDestination | null;
  requestTimeoutMs?: number;
}

function parseState(raw: string): PreviewFileState | null {
  try {
    const value = JSON.parse(raw) as Partial<PreviewFileState>;
    const dest = value.destination;
    if (
      typeof value.turnId !== 'string' ||
      typeof value.seq !== 'number' ||
      (value.phase !== 'working' && value.phase !== 'done') ||
      !dest ||
      typeof dest.channelType !== 'string' ||
      typeof dest.platformId !== 'string' ||
      !Array.isArray(value.tools)
    ) {
      return null;
    }
    for (const tool of value.tools as PreviewTool[]) {
      if (tool && typeof tool.detail !== 'string') delete tool.detail;
    }
    return value as PreviewFileState;
  } catch {
    return null;
  }
}

function readStateFile(session: PreviewSessionRef): PreviewFileState | null {
  try {
    return parseState(
      fs.readFileSync(path.join(sessionDir(session.agent_group_id, session.id), PREVIEW_STATE_FILE), 'utf8'),
    );
  } catch {
    return null;
  }
}

function resolveSessionTarget(session: PreviewSessionRef): PreviewDestination | null {
  if (!session.messaging_group_id) return null;
  const group = getMessagingGroup(session.messaging_group_id);
  if (!group) return null;
  return { channelType: group.channel_type, platformId: group.platform_id, threadId: session.thread_id ?? null };
}

function sameDestination(a: PreviewDestination, b: PreviewDestination): boolean {
  return a.channelType === b.channelType && a.platformId === b.platformId && a.threadId === (b.threadId ?? null);
}

export class PreviewPresenter {
  private readonly records = new Map<string, TurnRecord>();
  private readonly pending = new Map<string, { sessionId: string; rec: TurnRecord; closeAt: number }>();
  private readonly chats = new Map<string, ChatState>();
  private timer: NodeJS.Timeout | undefined;
  private readonly passes = new Map<string, Promise<void>>();
  private readonly readState: (session: PreviewSessionRef) => PreviewFileState | null;
  private readonly adapter: () => ChannelDeliveryAdapter | null;
  private readonly now: () => number;
  private readonly resolveTarget: (session: PreviewSessionRef) => PreviewDestination | null;
  private readonly requestTimeoutMs: number;

  constructor(private readonly deps: PreviewPresenterDeps) {
    this.readState = deps.readState ?? readStateFile;
    this.adapter = deps.adapter ?? getDeliveryAdapter;
    this.now = deps.now ?? Date.now;
    this.resolveTarget = deps.resolveTarget ?? resolveSessionTarget;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? PREVIEW_REQUEST_TIMEOUT_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), PREVIEW_TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.records.clear();
  }

  async tick(): Promise<void> {
    let sessions: PreviewSessionRef[];
    try {
      sessions = this.deps.listSessions();
    } catch (err) {
      log.debug('Preview presenter: session list failed', { err });
      return;
    }
    const live = new Set<string>();
    const started: Promise<void>[] = [];
    sessions = [...sessions].sort(
      (a, b) => (this.records.get(a.id)?.lastSentAt ?? 0) - (this.records.get(b.id)?.lastSentAt ?? 0),
    );
    for (const session of sessions) {
      live.add(session.id);
      if (this.passes.has(session.id)) continue;
      const pass = this.processSession(session)
        .catch((err) => log.debug('Preview presenter: session pass failed', { sessionId: session.id, err }))
        .finally(() => this.passes.delete(session.id));
      this.passes.set(session.id, pass);
      started.push(pass);
    }
    for (const [sessionId, rec] of this.records) {
      if (!live.has(sessionId)) {
        this.release(sessionId, rec);
        this.records.delete(sessionId);
      }
    }
    for (const [turnId, entry] of this.pending) {
      if (this.now() >= entry.closeAt) void this.closeNow(turnId);
    }
    await Promise.all(started);
  }

  finish(session: PreviewSessionRef): void {
    for (const [turnId, entry] of this.pending) {
      if (entry.sessionId === session.id) void this.closeNow(turnId);
    }
  }

  async seal(session: PreviewSessionRef): Promise<void> {
    let rec = this.records.get(session.id);
    if (!rec) {
      const state = this.readState(session);
      if (!state) return;
      rec = this.newRecord(state, session);
      this.records.set(session.id, rec);
    }
    rec.sealed = true;
    await rec.inflight;
    this.release(session.id, rec);
  }

  private authorized(rec: TurnRecord, state: PreviewFileState): boolean {
    if (rec.target && sameDestination(state.destination, rec.target)) return true;
    log.debug('Preview destination does not match the session conversation', { turnId: state.turnId });
    return false;
  }

  private newRecord(state: PreviewFileState, session: PreviewSessionRef): TurnRecord {
    let target: PreviewDestination | null = null;
    try {
      target = this.resolveTarget(session);
    } catch (err) {
      log.debug('Preview presenter: target lookup failed', { sessionId: session.id, err });
    }
    const rec: TurnRecord = {
      turnId: state.turnId,
      firstSeenAt: this.now(),
      lastSeq: 0,
      latest: state,
      nextSendAt: 0,
      lastSentAt: 0,
      pausedUntil: 0,
      failures: 0,
      sealed: false,
      abandoned: false,
      shown: false,
      inflight: null,
      target,
    };
    if (!this.authorized(rec, state)) {
      rec.abandoned = true;
    }
    return rec;
  }

  private release(_sessionId: string, rec: TurnRecord, immediate = false): void {
    if (!rec.shown) return;
    rec.shown = false;
    const wait = immediate ? 0 : PREVIEW_CLOSE_GRACE_MS;
    this.pending.set(rec.turnId, { sessionId: _sessionId, rec, closeAt: this.now() + wait });
    if (immediate) void this.closeNow(rec.turnId);
  }

  private async closeNow(turnId: string): Promise<void> {
    const entry = this.pending.get(turnId);
    if (!entry) return;
    this.pending.delete(turnId);
    const { rec, sessionId } = entry;
    const dest = rec.target;
    if (!dest) return;
    try {
      await rec.inflight;
      await this.adapter()?.closePreview?.(
        dest.channelType,
        { platformId: dest.platformId, threadId: dest.threadId, turnId: rec.turnId },
        'ended',
      );
    } catch (err) {
      log.debug('Preview close failed', { sessionId, err });
    }
  }

  private chatState(dest: PreviewDestination): ChatState {
    const key = `${dest.channelType}|${dest.platformId}`;
    let chat = this.chats.get(key);
    if (!chat) {
      chat = { sends: [], pausedUntil: 0 };
      this.chats.set(key, chat);
    }
    return chat;
  }

  private takeBudget(chat: ChatState, now: number): boolean {
    chat.sends = chat.sends.filter((at) => now - at < PREVIEW_CHAT_BUDGET_WINDOW_MS);
    if (chat.sends.length >= PREVIEW_CHAT_BUDGET) return false;
    chat.sends.push(now);
    return true;
  }

  private async processSession(session: PreviewSessionRef): Promise<void> {
    const state = this.readState(session);
    let rec = this.records.get(session.id);
    if (!state) {
      if (rec) {
        this.release(session.id, rec);
        this.records.delete(session.id);
      }
      return;
    }
    if (rec && rec.turnId !== state.turnId) {
      this.release(session.id, rec);
      rec = undefined;
    }
    if (!rec) {
      for (const [turnId, entry] of this.pending) {
        if (entry.sessionId === session.id) void this.closeNow(turnId);
      }
      rec = this.newRecord(state, session);
      this.records.set(session.id, rec);
    }
    if (state.seq !== rec.lastSeq) {
      rec.lastSeq = state.seq;
      if (!rec.sealed && !rec.abandoned) {
        if (this.authorized(rec, state)) {
          rec.latest = state;
        } else {
          this.abandon(session.id, rec);
        }
      }
    }
    if (rec.sealed || rec.abandoned) return;
    if (state.phase === 'done') {
      rec.sealed = true;
      this.release(session.id, rec);
      return;
    }
    const now = this.now();
    if (!rec.target || rec.inflight) return;
    if (now - rec.firstSeenAt < PREVIEW_FIRST_DELAY_MS || now < rec.nextSendAt || now < rec.pausedUntil) return;

    const adapter = this.adapter();
    const dest = rec.target;
    if (
      !adapter?.streamingMode ||
      !adapter.updatePreview ||
      adapter.streamingMode(dest.channelType, dest.platformId, dest.threadId) !== 'edit'
    ) {
      rec.abandoned = true;
      return;
    }
    const chat = this.chatState(dest);
    if (now < chat.pausedUntil || !this.takeBudget(chat, now)) return;
    const content: PreviewContent = {
      turnId: rec.turnId,
      seq: rec.latest.seq,
      tools: rec.latest.tools,
      elapsedMs: now - rec.firstSeenAt,
    };
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<PreviewResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ ok: false, permanent: false, reason: 'request timed out' });
      }, this.requestTimeoutMs);
    });
    const request: Promise<PreviewResult> = (async () => {
      try {
        return await adapter.updatePreview!(
          dest.channelType,
          { platformId: dest.platformId, threadId: dest.threadId, turnId: rec.turnId },
          content,
          controller.signal,
        );
      } catch (err) {
        return { ok: false as const, permanent: false, reason: err instanceof Error ? err.message : String(err) };
      }
    })();
    const bounded = Promise.race([request, timedOut]).finally(() => clearTimeout(timer));
    rec.inflight = bounded;
    const result = await bounded;
    rec.inflight = null;
    const after = this.now();
    if (result.ok) {
      rec.failures = 0;
      rec.nextSendAt = after + PREVIEW_CHANGE_INTERVAL_MS;
      rec.lastSentAt = after;
      rec.shown = true;
      if (rec.sealed) this.release(session.id, rec);
      return;
    }
    if (rec.sealed) return;
    log.debug('Preview update failed', { sessionId: session.id, reason: result.reason });
    if (result.retryAfterMs !== undefined) {
      if (result.retryAfterMs > PREVIEW_MAX_RETRY_AFTER_MS) this.abandon(session.id, rec);
      else chat.pausedUntil = after + result.retryAfterMs;
      return;
    }
    rec.failures += 1;
    if (result.permanent || rec.failures >= PREVIEW_MAX_FAILURES) this.abandon(session.id, rec);
    else rec.nextSendAt = after + PREVIEW_CHANGE_INTERVAL_MS;
  }

  private abandon(sessionId: string, rec: TurnRecord): void {
    rec.abandoned = true;
    this.release(sessionId, rec, true);
  }
}

let presenter: PreviewPresenter | null = null;

export function startPreviewPresenter(listSessions: () => PreviewSessionRef[]): void {
  if (presenter) return;
  presenter = new PreviewPresenter({ listSessions });
  presenter.start();
}

export function stopPreviewPresenter(): void {
  presenter?.stop();
  presenter = null;
}

export function endPreview(session: PreviewSessionRef): void {
  try {
    presenter?.finish(session);
  } catch (err) {
    log.debug('Preview finish failed', { sessionId: session.id, err });
  }
}

export async function sealPreview(session: PreviewSessionRef): Promise<void> {
  try {
    await presenter?.seal(session);
  } catch (err) {
    log.debug('Preview seal failed', { sessionId: session.id, err });
  }
}
