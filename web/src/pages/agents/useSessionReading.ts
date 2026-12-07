import { useEffect, useMemo, useRef, useState } from 'react';
import {
  sessionDrawerUrl,
  sessionUsageUrl,
  useFetchJson,
  useSessionTurnPages,
  type SessionDrawerData,
  type SessionTranscriptData,
  type SessionUsageData,
  type TranscriptItemView,
} from '../../hooks/useSessionDetail';
import { useEvents } from '../../hooks/useEvents';
import { mergeConversationOutbound } from '../sessions/conversationOutbound';
import type { ConversationView } from '../sessions/ConversationView';

type ConversationProps = Parameters<typeof ConversationView>[0];

export function useSessionReading(sessionId: string, focusId: string | null) {
  const drawer = useFetchJson<SessionDrawerData>(sessionDrawerUrl(sessionId));
  const turnPages = useSessionTurnPages(sessionId, true);
  const pageData = turnPages.data;
  const usage = useFetchJson<SessionUsageData>(sessionUsageUrl(sessionId));

  const pageTurns = useMemo(() => pageData?.turns ?? [], [pageData]);
  const inbound = useMemo(
    () => (pageData ? pageTurns.map((turn) => turn.inbound) : (drawer.data?.recentInbound ?? [])),
    [drawer.data?.recentInbound, pageData, pageTurns],
  );
  const outbound = pageData
    ? mergeConversationOutbound(
        [...pageTurns.flatMap((turn) => turn.outbound), ...pageData.standalone],
        drawer.data?.recentOutbound ?? [],
        pageData.hasMore ? (pageTurns[0]?.inbound.timestamp ?? null) : null,
      )
    : (drawer.data?.recentOutbound ?? []);
  const turnMeta = useMemo(
    () => (pageData ? new Map(pageTurns.map((turn) => [turn.inbound.id, turn])) : null),
    [pageData, pageTurns],
  );
  const transcript: SessionTranscriptData | null = pageData
    ? {
        session: pageData.session,
        items: pageTurns.flatMap((turn) => turn.trace.items),
        skipped: { encryptedReasoning: pageData.trace.encryptedReasoning },
        files: pageData.trace.files,
        hasMore: false,
        nextCursor: null,
        readErrors: pageData.trace.readErrors,
      }
    : null;
  const readErrors = [...(drawer.data?.readErrors ?? []), ...(pageData?.readErrors ?? [])].filter(
    (error, index, all) =>
      all.findIndex((other) => other.source === error.source && other.message === error.message) === index,
  );
  const lastTurnItems: TranscriptItemView[] = useMemo(() => {
    for (let index = pageTurns.length - 1; index >= 0; index -= 1) {
      const items = pageTurns[index]?.trace.items ?? [];
      if (items.length > 0) return items;
    }
    return [];
  }, [pageTurns]);

  useEffect(() => {
    if (!focusId || inbound.some((row) => row.id === focusId) || !pageData?.hasMore || turnPages.loadingEarlier) return;
    void turnPages.loadEarlier();
  }, [inbound, focusId, pageData?.hasMore, turnPages]);

  const events = useEvents({ sessionId, limit: 100, pollMs: 5000, enabled: true });
  const oldestTurnAt = useMemo(() => {
    const times = inbound.map((row) => Date.parse(row.timestamp)).filter((value) => Number.isFinite(value));
    return times.length > 0 ? Math.min(...times) : null;
  }, [inbound]);
  const loadingMoreEvents = useRef(false);
  const triedAtCount = useRef(-1);
  const [eventsPaged, setEventsPaged] = useState(0);
  const { data: eventRows, hasMore, hasLoaded, loading: eventsLoading, loadMore } = events;
  useEffect(() => {
    if (!hasLoaded || eventsLoading || !hasMore || oldestTurnAt === null || loadingMoreEvents.current) return;
    const oldestEventAt = Math.min(...eventRows.map((event) => Date.parse(event.occurredAt)));
    if (eventRows.length > 0 && oldestEventAt <= oldestTurnAt) return;
    if (triedAtCount.current === eventRows.length) return;
    triedAtCount.current = eventRows.length;
    loadingMoreEvents.current = true;
    void loadMore().finally(() => {
      loadingMoreEvents.current = false;
      setEventsPaged((count) => count + 1);
    });
  }, [hasLoaded, eventsLoading, hasMore, eventRows, oldestTurnAt, loadMore, eventsPaged]);

  const processing = (drawer.data?.processing ?? []).some((row) => row.status === 'processing');

  const conversation: Omit<ConversationProps, 'focusMessageId' | 'onlyTurnId'> = {
    sessionId,
    inbound,
    outbound,
    processing: pageData?.processing ?? drawer.data?.processing ?? [],
    transcript,
    transcriptLoading: turnPages.loading,
    transcriptError: turnPages.error,
    usage: usage.data,
    conversationError: turnPages.error,
    conversationOutboundTruncated: pageData?.outboundTruncated ?? drawer.data?.outboundTruncated ?? false,
    currentTool: drawer.data?.currentTool ?? null,
    events: events.data,
    showEvents: true,
    onReloadTranscript: () => void turnPages.refresh(),
    turnMeta,
    unboundTrace: pageData?.trace.unbound ?? [],
    history: pageData
      ? {
          totalTurns: pageData.totalTurns,
          hasEarlier: pageData.hasMore,
          loadingEarlier: turnPages.loadingEarlier,
          error: turnPages.earlierError,
          onLoadEarlier: () => void turnPages.loadEarlier(),
        }
      : null,
  };

  return { drawer, usage, turnPages, readErrors, lastTurnItems, processing, conversation, inbound };
}
