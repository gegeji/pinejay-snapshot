import { httpError } from '../lib/apiError';
import type { ProductFailure } from '../../../src/shared/i18n/product-errors';
import type { MessageRef } from '../../../src/shared/i18n/messages';
import type * as Wire from '../../../src/shared/contracts/shared/session-detail-wire';
import type { Compat } from '../lib/wire-compat';
import { useCallback, useEffect, useRef, useState } from 'react';

import { apiFetch } from '../lib/apiFetch.js';

export { useFetchJson } from './useFetchJson.js';
export type { FetchJsonResult, UseFetchJsonOptions } from './useFetchJson.js';

type ReadErrorView = Wire.SessionReadError<ProductFailure>;

export type DrawerSessionRef = Compat<
  Wire.SessionDrawerSession,
  Exclude<keyof Wire.SessionDrawerSession, 'id' | 'agentGroupId'>
>;
export type DrawerProcessingRow = Wire.SessionProcessingRow;
export type DrawerInboundMsg = Compat<Wire.SessionInboundRow, 'channel_type'>;
export type DrawerTaskOutcome = Wire.TurnTaskOutcome;
export type DrawerOutboundMsg = Compat<Wire.SessionOutboundRow, 'delivery_status' | 'delivered_at' | 'channel_type'>;

export type SessionDrawerData = Omit<
  Compat<Wire.SessionDrawerResponse<ProductFailure>, 'currentTool' | 'outboundTruncated'>,
  'session' | 'recentInbound' | 'recentOutbound' | 'readErrors'
> & {
  session: DrawerSessionRef | null;
  recentInbound: DrawerInboundMsg[];
  recentOutbound: DrawerOutboundMsg[];
  readErrors: ReadErrorView[];
};

export type SessionConversationData = Omit<
  Wire.SessionConversationResponse<ProductFailure>,
  'session' | 'inbound' | 'outbound' | 'readErrors'
> & {
  session: DrawerSessionRef | null;
  inbound: DrawerInboundMsg[];
  outbound: DrawerOutboundMsg[];
  readErrors: ReadErrorView[];
};

export type TranscriptPromptSectionView = Wire.TranscriptPromptSection<MessageRef>;
export type TranscriptSemanticRecordView = Wire.TranscriptSemanticRecord<MessageRef>;
export type TranscriptItemView = Wire.TranscriptItem<MessageRef>;

export type SessionTranscriptData = Omit<Wire.SessionTranscriptResponse<MessageRef, ProductFailure>, 'session'> & {
  session: DrawerSessionRef | null;
};

export type SessionLogsData = Omit<Wire.SessionLogsResponse<ProductFailure>, 'session'> & {
  session: DrawerSessionRef | null;
};

export type { UsageBreakdownRow } from '../../../src/shared/contracts/shared/session-detail-wire';

export type SessionUsageTurn = Compat<Wire.LedgerSessionUsageTurn, 'modelIds' | 'cacheReadTokens' | 'cacheWriteTokens'>;

export type SessionUsageData = Omit<Wire.LedgerSessionUsageResult<ProductFailure>, 'turns'> & {
  turns: SessionUsageTurn[];
};

export function sessionDrawerUrl(sessionId: string): string {
  return `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}`;
}
export function sessionConversationUrl(sessionId: string, cursor?: string | null): string {
  const base = `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}/conversation`;
  return cursor ? `${base}?cursor=${encodeURIComponent(cursor)}` : base;
}
export function sessionTranscriptUrl(sessionId: string, cursor?: string | null): string {
  const base = `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}/transcript`;
  return cursor ? `${base}?cursor=${encodeURIComponent(cursor)}` : base;
}
export function sessionTurnsUrl(sessionId: string, cursor?: string | null): string {
  const base = `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}/turns`;
  return cursor ? `${base}?cursor=${encodeURIComponent(cursor)}` : base;
}
export function sessionLogsUrl(sessionId: string): string {
  return `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}/logs`;
}
export function sessionUsageUrl(sessionId: string): string {
  return `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}/usage`;
}

function compactIdentityValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return `${value.length}:${value.slice(0, 160)}:${value.slice(-40)}`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const serialized = JSON.stringify(value);
    return `${serialized.length}:${serialized.slice(0, 160)}:${serialized.slice(-40)}`;
  } catch {
    return Object.prototype.toString.call(value);
  }
}

export function transcriptItemIdentity(item: TranscriptItemView): string {
  if (item.id) return `id:${item.id}`;
  if (item.tool?.callId) return `tool:${item.source ?? ''}:${item.providerTurnId ?? ''}:${item.tool.callId}`;
  const semantic = item.semantic;
  if (semantic?.type === 'message_envelope') {
    return [
      'message',
      semantic.role,
      semantic.messageId ?? '',
      semantic.source ?? '',
      item.timestamp ?? semantic.messageTime ?? '',
    ].join(':');
  }
  if (semantic && 'callId' in semantic && typeof semantic.callId === 'string' && semantic.callId.length > 0) {
    return `semantic-call:${semantic.type}:${semantic.callId}`;
  }
  if (semantic && 'turnId' in semantic && typeof semantic.turnId === 'string' && semantic.turnId.length > 0) {
    return `semantic-turn:${semantic.type}:${semantic.turnId}:${item.timestamp ?? ''}`;
  }
  return [
    item.kind,
    item.timestamp ?? '',
    semantic?.type ?? '',
    compactIdentityValue(item.text ?? item.tool?.arguments ?? item.raw ?? item.messageData ?? semantic),
  ].join(':');
}

export function transcriptCallIdentity(item: TranscriptItemView, fallback: string): string {
  const callId = item.tool?.callId ?? (item.semantic && 'callId' in item.semantic ? item.semantic.callId : null);
  if (!callId) return item.id ?? fallback;
  return item.source || item.providerTurnId ? `${item.source ?? ''}:${item.providerTurnId ?? ''}:${callId}` : callId;
}

function dedupeTranscriptItems(items: TranscriptItemView[]): TranscriptItemView[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const id = transcriptItemIdentity(item);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export function mergeSessionTranscriptPages(
  current: SessionTranscriptData,
  older: SessionTranscriptData,
): SessionTranscriptData {
  const currentItems = dedupeTranscriptItems(current.items);
  const currentIds = new Set(currentItems.map(transcriptItemIdentity));
  const olderItems = dedupeTranscriptItems(older.items).filter((item) => !currentIds.has(transcriptItemIdentity(item)));
  const nextCursor = older.nextCursor ?? null;
  return {
    session: current.session ?? older.session,
    items: [...olderItems, ...currentItems],
    skipped: {
      encryptedReasoning: Math.max(current.skipped.encryptedReasoning, older.skipped.encryptedReasoning),
    },
    files: [...new Set([...older.files, ...current.files])],
    hasMore: nextCursor !== null,
    nextCursor,
    readErrors: [...current.readErrors, ...older.readErrors].filter(
      (error, index, all) =>
        all.findIndex((candidate) => candidate.source === error.source && candidate.message === error.message) ===
        index,
    ),
  };
}

function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

export function mergeSessionConversationPages(
  current: SessionConversationData,
  older: SessionConversationData,
): SessionConversationData {
  return {
    session: current.session ?? older.session,
    inbound: dedupeById([...current.inbound, ...older.inbound]),
    outbound: dedupeById([...current.outbound, ...older.outbound]),
    processing: dedupeById(
      [...current.processing, ...older.processing].map((row) => ({ ...row, id: row.message_id })),
    ).map(({ id: _id, ...row }) => row),
    outboundTruncated: current.outboundTruncated || older.outboundTruncated,
    hasMore: Boolean(older.nextCursor),
    nextCursor: older.nextCursor ?? null,
    readErrors: [...current.readErrors, ...older.readErrors].filter(
      (error, index, all) =>
        all.findIndex((candidate) => candidate.source === error.source && candidate.message === error.message) ===
        index,
    ),
  };
}

export type TurnUsageRecordView = Wire.TurnUsageRecord;
export type ClaudeTraceUnavailableView = Wire.ClaudeTraceUnavailable;

export type SessionTurnTraceView = Compat<Wire.SessionTurnTrace<MessageRef>, 'unavailable'>;

export type SessionTurnView = Omit<Wire.SessionTurn<MessageRef>, 'inbound' | 'outbound' | 'trace'> & {
  inbound: DrawerInboundMsg;
  outbound: DrawerOutboundMsg[];
  trace: SessionTurnTraceView;
};

type TurnPageTrace = Wire.SessionTurnPage<MessageRef, ProductFailure>['trace'];

export type SessionTurnPageData = Omit<
  Wire.SessionTurnPage<MessageRef, ProductFailure>,
  'session' | 'turns' | 'standalone' | 'trace' | 'readErrors'
> & {
  session: DrawerSessionRef | null;
  turns: SessionTurnView[];
  standalone: DrawerOutboundMsg[];
  trace: Compat<TurnPageTrace, 'claude'>;
  readErrors: ReadErrorView[];
};

function uniqueErrors<T extends { source: string; message: string }>(errors: T[]): T[] {
  return errors.filter(
    (error, index, all) =>
      all.findIndex((candidate) => candidate.source === error.source && candidate.message === error.message) === index,
  );
}

export function mergeSessionTurnPages(current: SessionTurnPageData, older: SessionTurnPageData): SessionTurnPageData {
  const shown = new Set(current.turns.map((turn) => turn.inbound.id));
  const shownStandalone = new Set(current.standalone.map((row) => row.id));
  const unboundIds = new Set(current.trace.unbound.map(transcriptItemIdentity));
  return {
    session: current.session ?? older.session,
    totalTurns: current.totalTurns ?? older.totalTurns,
    turns: [...older.turns.filter((turn) => !shown.has(turn.inbound.id)), ...current.turns],
    standalone: [...older.standalone.filter((row) => !shownStandalone.has(row.id)), ...current.standalone],
    processing: dedupeById(
      [...current.processing, ...older.processing].map((row) => ({ ...row, id: row.message_id })),
    ).map(({ id: _id, ...row }) => row),
    outboundTruncated: current.outboundTruncated || older.outboundTruncated,
    trace: {
      files: [...new Set([...older.trace.files, ...current.trace.files])],
      encryptedReasoning: current.trace.encryptedReasoning + older.trace.encryptedReasoning,
      unbound: [
        ...older.trace.unbound.filter((item) => !unboundIds.has(transcriptItemIdentity(item))),
        ...current.trace.unbound,
      ],
      omittedUnbound: current.trace.omittedUnbound + older.trace.omittedUnbound,
      readErrors: uniqueErrors([...current.trace.readErrors, ...older.trace.readErrors]),
      claude: current.trace.claude ?? older.trace.claude ?? null,
    },
    hasMore: older.nextCursor !== null,
    nextCursor: older.nextCursor,
    readErrors: uniqueErrors([...current.readErrors, ...older.readErrors]),
  };
}

export interface SessionTurnPagesResult {
  data: SessionTurnPageData | null;
  loading: boolean;
  loadingEarlier: boolean;
  error: Error | null;
  earlierError: Error | null;
  refresh: () => Promise<void>;
  loadEarlier: () => Promise<void>;
}

export function useSessionTurnPages(sessionId: string | null, enabled = true): SessionTurnPagesResult {
  const [data, setData] = useState<SessionTurnPageData | null>(null);
  const [loading, setLoading] = useState(enabled && Boolean(sessionId));
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [earlierError, setEarlierError] = useState<Error | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const inFlightCursor = useRef<string | null>(null);

  const fetchPage = useCallback(
    async (cursor: string | null, replace: boolean): Promise<void> => {
      if (!enabled || !sessionId) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      inFlightCursor.current = cursor;
      if (replace) setLoading(true);
      else setLoadingEarlier(true);
      try {
        const response = await apiFetch(sessionTurnsUrl(sessionId, cursor), { signal: controller.signal });
        if (!response.ok) throw await httpError(response);
        const page = (await response.json()) as SessionTurnPageData;
        setData((current) => (replace || current === null ? page : mergeSessionTurnPages(current, page)));
        if (replace) setError(null);
        setEarlierError(null);
      } catch (err) {
        if ((err as { name?: string }).name !== 'AbortError') {
          const failure = err instanceof Error ? err : new Error(String(err));
          if (replace) setError(failure);
          else setEarlierError(failure);
        }
      } finally {
        if (abortRef.current === controller) {
          inFlightCursor.current = null;
          setLoading(false);
          setLoadingEarlier(false);
        }
      }
    },
    [enabled, sessionId],
  );

  useEffect(() => {
    abortRef.current?.abort();
    setData(null);
    setError(null);
    setEarlierError(null);
    setLoading(enabled && Boolean(sessionId));
    setLoadingEarlier(false);
    if (enabled && sessionId) void fetchPage(null, true);
    return () => abortRef.current?.abort();
  }, [enabled, fetchPage, sessionId]);

  const refresh = useCallback(async () => fetchPage(null, true), [fetchPage]);
  const loadEarlier = useCallback(async () => {
    const cursor = data?.nextCursor;
    if (!cursor || loading || inFlightCursor.current === cursor) return;
    await fetchPage(cursor, false);
  }, [data?.nextCursor, fetchPage, loading]);

  return { data, loading, loadingEarlier, error, earlierError, refresh, loadEarlier };
}
