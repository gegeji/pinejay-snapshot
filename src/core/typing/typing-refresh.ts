import fs from 'fs';

import { getDeliveryAdapter } from '../delivery/delivery-adapter.js';
import { log } from '../../shared/log.js';
import { heartbeatPath, sessionHasProcessingClaim } from '../session/session-manager.js';

const TYPING_REFRESH_MS = 4000;
const TYPING_GRACE_MS = 15000;
const HEARTBEAT_FRESH_MS = 6000;
const POST_DELIVERY_PAUSE_MS = 10000;

interface TypingTarget {
  agentGroupId: string;
  channelType: string;
  platformId: string;
  threadId: string | null;
  interval: NodeJS.Timeout;
  startedAt: number;
  pausedUntil: number;
}

const typingRefreshers = new Map<string, TypingTarget>();

async function triggerTyping(channelType: string, platformId: string, threadId: string | null): Promise<void> {
  await getDeliveryAdapter()?.setTyping?.(channelType, platformId, threadId);
}

function fireTyping(channelType: string, platformId: string, threadId: string | null, context: string): void {
  triggerTyping(channelType, platformId, threadId).catch((err) => {
    log.warn(`triggerTyping failed (${context})`, { channelType, platformId, threadId, err });
  });
}

function isHeartbeatFresh(agentGroupId: string, sessionId: string): boolean {
  const hbPath = heartbeatPath(agentGroupId, sessionId);
  try {
    const stat = fs.statSync(hbPath);
    return Date.now() - stat.mtimeMs < HEARTBEAT_FRESH_MS;
  } catch {
    return false;
  }
}

export function startTypingRefresh(
  sessionId: string,
  agentGroupId: string,
  channelType: string,
  platformId: string,
  threadId: string | null,
): void {
  const existing = typingRefreshers.get(sessionId);
  if (existing) {
    fireTyping(channelType, platformId, threadId, 'refresh restart');
    existing.startedAt = Date.now();
    existing.pausedUntil = 0;
    return;
  }

  fireTyping(channelType, platformId, threadId, 'immediate tick');
  const startedAt = Date.now();
  const interval = setInterval(() => {
    const entry = typingRefreshers.get(sessionId);
    if (!entry) return;

    if (entry.pausedUntil > Date.now()) return;

    const withinGrace = Date.now() - entry.startedAt < TYPING_GRACE_MS;
    if (
      withinGrace ||
      isHeartbeatFresh(entry.agentGroupId, sessionId) ||
      sessionHasProcessingClaim(entry.agentGroupId, sessionId)
    ) {
      fireTyping(entry.channelType, entry.platformId, entry.threadId, 'periodic refresh');
      return;
    }

    clearInterval(entry.interval);
    typingRefreshers.delete(sessionId);
  }, TYPING_REFRESH_MS);
  interval.unref();
  typingRefreshers.set(sessionId, {
    agentGroupId,
    channelType,
    platformId,
    threadId,
    interval,
    startedAt,
    pausedUntil: 0,
  });
}

export function pauseTypingRefreshAfterDelivery(sessionId: string): void {
  const entry = typingRefreshers.get(sessionId);
  if (!entry) return;
  entry.pausedUntil = Date.now() + POST_DELIVERY_PAUSE_MS;
}

export function stopTypingRefresh(sessionId: string): void {
  const entry = typingRefreshers.get(sessionId);
  if (!entry) return;
  clearInterval(entry.interval);
  typingRefreshers.delete(sessionId);
}
