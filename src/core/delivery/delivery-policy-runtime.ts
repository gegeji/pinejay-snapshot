import { contentDisablesLinkPreviews } from '../../shared/channels/link-previews.js';
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';

import { markDelivered } from '../../shared/db/session-db.js';
import { upsertCachedMessage } from '../../shared/db/message-cache.js';
import { openInboundDb } from '../session/session-manager.js';
import { log } from '../../shared/log.js';
import { getDeliveryAdapter } from './delivery-adapter.js';
import { type OutboundFile, type PlatformCallReceiptController } from '../../shared/channels/adapter.js';
import type { Session } from '../../shared/types.js';
import type { ChannelSendLedger, ChannelSendLevel } from './delivery-effects.js';
import type {
  DeliveryAttemptCompletion,
  DeliveryAttemptOutcome,
  DeliveryPolicy,
  DeliveryPolicyMessage,
  DeliveryPolicyPresentation,
  DeliveryPolicyStageResult,
  DeliveryPolicyState,
} from '../../shared/contracts/delivery-policy.js';

export async function withSessionInboundDb<T>(
  agentGroupId: string,
  sessionId: string,
  fn: (db: Database.Database) => T | Promise<T>,
): Promise<T> {
  const db = openInboundDb(agentGroupId, sessionId);
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

type DeliveryPolicyStageName = 'afterContentParsed' | 'afterDestinationAuthorized' | 'beforeChannelSend';

export interface DeliveryMessageAdmission {
  deadlineAt?: number;
  admittedAt: number;
  partOccurrences: Map<string, number>;
  completedParts: Map<string, string | null>;
  ledger: ChannelSendLedger;
  linkPreviewsOff?: boolean;
}

export function admitDeliveryMessage(options: {
  deadlineAt?: number;
  completedParts: Map<string, string | null>;
  ledger: ChannelSendLedger;
}): DeliveryMessageAdmission | null {
  const admittedAt = Date.now();
  if (options.deadlineAt !== undefined && admittedAt >= options.deadlineAt) return null;
  return {
    deadlineAt: options.deadlineAt,
    admittedAt,
    partOccurrences: new Map(),
    completedParts: options.completedParts,
    ledger: options.ledger,
  };
}

async function sendWithIntent(
  admission: DeliveryMessageAdmission,
  level: ChannelSendLevel,
  partKey: string,
  call: () => Promise<string | undefined>,
): Promise<{ effectId: string; platformMessageId: string | undefined }> {
  const effectId = await admission.ledger.begin(level, partKey);
  try {
    return { effectId, platformMessageId: await call() };
  } catch (err) {
    await admission.ledger.fail(effectId, err);
    throw err;
  }
}

function appendDeliveryHashField(hash: ReturnType<typeof createHash>, value: string | Buffer): void {
  const bytes = typeof value === 'string' ? Buffer.from(value) : value;
  hash.update(String(bytes.length));
  hash.update(':');
  hash.update(bytes);
  hash.update(';');
}

function deliveryPartFingerprint(
  channelType: string,
  platformId: string,
  threadId: string | null,
  kind: string,
  content: string,
  files?: OutboundFile[],
): string {
  const hash = createHash('sha256');
  for (const value of [channelType, platformId, threadId ?? '', kind, content]) appendDeliveryHashField(hash, value);
  for (const file of files ?? []) {
    appendDeliveryHashField(hash, file.filename);
    appendDeliveryHashField(hash, file.mimeType ?? '');
    appendDeliveryHashField(hash, file.data);
  }
  return hash.digest('hex');
}

function assertDeliveryMessageAdmitted(admission: DeliveryMessageAdmission): void {
  if (admission.deadlineAt !== undefined && admission.admittedAt >= admission.deadlineAt) {
    throw new Error('delivery message was not admitted before the shutdown deadline');
  }
}

function withoutLinkPreviews(content: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return content;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return content;
  if ((parsed as { link_preview?: unknown }).link_preview === false) return content;
  return JSON.stringify({ ...parsed, link_preview: false });
}

export async function deliverThroughConfiguredAdapter(
  admission: DeliveryMessageAdmission,
  channelType: string,
  platformId: string,
  threadId: string | null,
  kind: string,
  content: string,
  files?: OutboundFile[],
): Promise<string | undefined> {
  assertDeliveryMessageAdmitted(admission);
  if (admission.linkPreviewsOff) content = withoutLinkPreviews(content);
  const fingerprint = deliveryPartFingerprint(channelType, platformId, threadId, kind, content, files);
  const occurrence = admission.partOccurrences.get(fingerprint) ?? 0;
  admission.partOccurrences.set(fingerprint, occurrence + 1);
  const partKey = `${fingerprint}:${occurrence}`;
  if (admission.completedParts.has(partKey)) {
    return admission.completedParts.get(partKey) ?? undefined;
  }
  const adapter = getDeliveryAdapter();
  if (!adapter) throw new Error('No delivery adapter configured');

  let controllerUsed = false;
  const controller: PlatformCallReceiptController = {
    async send(part, call) {
      controllerUsed = true;
      const innerFingerprint = deliveryPartFingerprint(
        channelType,
        platformId,
        threadId,
        part.kind,
        part.content,
        part.files,
      );
      const innerOccurrence = admission.partOccurrences.get(innerFingerprint) ?? 0;
      admission.partOccurrences.set(innerFingerprint, innerOccurrence + 1);
      const innerPartKey = `${innerFingerprint}:${innerOccurrence}`;
      if (admission.completedParts.has(innerPartKey)) {
        return admission.completedParts.get(innerPartKey) ?? undefined;
      }
      const inner = await sendWithIntent(admission, 'part', innerPartKey, call);
      await admission.ledger.complete(inner.effectId, innerPartKey, inner.platformMessageId ?? null);
      admission.completedParts.set(innerPartKey, inner.platformMessageId ?? null);
      return inner.platformMessageId;
    },
  };
  const outer = await sendWithIntent(admission, 'deliver', partKey, () =>
    adapter.deliver(channelType, platformId, threadId, kind, content, files, controller),
  );
  const platformMessageId = outer.platformMessageId;

  if (!controllerUsed) {
    await admission.ledger.complete(outer.effectId, partKey, platformMessageId ?? null);
    admission.completedParts.set(partKey, platformMessageId ?? null);
  } else {
    await admission.ledger.finish(outer.effectId);
  }
  return platformMessageId;
}

export interface DeliveryPolicyAttemptContext {
  policy: Readonly<DeliveryPolicy>;
  message: DeliveryPolicyMessage;
  state: DeliveryPolicyState;
  presentation: DeliveryPolicyPresentation;
  completionInvoked: boolean;
  admission: DeliveryMessageAdmission;
}

export interface DeliveryPolicyAttemptRef {
  current: DeliveryPolicyAttemptContext | null;
}

export interface DeliveryMessageResult {
  platformMsgId: string | undefined;
  finalPlatformMsgId: string | undefined;
  markedDelivered: boolean;
  visible: boolean;
  outcome: 'accepted' | 'captured';
  policyAttempt: DeliveryPolicyAttemptContext | null;
}

export function createDeliveryPolicyAttempt(
  policy: Readonly<DeliveryPolicy>,
  msg: {
    id: string;
    kind: string;
    platform_id: string | null;
    channel_type: string | null;
    thread_id: string | null;
    in_reply_to: string | null;
  },
  content: Record<string, unknown>,
  admission: DeliveryMessageAdmission,
): DeliveryPolicyAttemptContext {
  return {
    policy,
    message: { ...msg, content },
    state: undefined,
    presentation: { textSplitting: 'default' },
    completionInvoked: false,
    admission,
  };
}

export async function runDeliveryPolicyStage(
  attempt: DeliveryPolicyAttemptContext,
  stage: DeliveryPolicyStageName,
  session: Session,
): Promise<DeliveryPolicyStageResult> {
  const result = await attempt.policy[stage]({
    message: attempt.message,
    session,
    state: attempt.state,
  });
  attempt.message = result.message;
  attempt.state = result.state;
  if (contentDisablesLinkPreviews(result.message.content)) attempt.admission.linkPreviewsOff = true;
  if (result.decision === 'continue' && result.presentation) {
    attempt.presentation = result.presentation;
  }
  return result;
}

export async function completeDeliveryPolicyAttempt(args: {
  attempt: DeliveryPolicyAttemptContext;
  session: Session;
  outcome: DeliveryAttemptOutcome;
  firstPlatformMessageId: string | null;
  finalPlatformMessageId: string | null;
  cache?: { text: string };
  error?: unknown;
  errorSummary?: string;
}): Promise<boolean> {
  const { attempt, session } = args;
  if (attempt.completionInvoked) {
    throw new Error(`delivery policy completion invoked twice for ${attempt.message.id}`);
  }
  attempt.completionInvoked = true;

  let receiptInvocationStarted = false;
  let markedDelivered = false;
  const markDeliveredOnce: DeliveryAttemptCompletion['markDeliveredOnce'] = async (platformMessageId) => {
    if (args.outcome !== 'accepted' && args.outcome !== 'captured') {
      throw new Error(`delivery receipt is forbidden for ${args.outcome} attempt ${attempt.message.id}`);
    }
    if (receiptInvocationStarted) {
      throw new Error(`delivery receipt invoked twice for ${attempt.message.id}`);
    }
    receiptInvocationStarted = true;
    await withSessionInboundDb(session.agent_group_id, session.id, (inDb) => {
      markDelivered(inDb, attempt.message.id, platformMessageId, {
        channelType: attempt.message.channel_type,
        platformId: attempt.message.platform_id,
        threadId: attempt.message.thread_id,
      });
    });
    markedDelivered = true;
    if (
      args.outcome === 'accepted' &&
      args.cache &&
      platformMessageId &&
      attempt.message.channel_type &&
      attempt.message.platform_id
    ) {
      cacheDeliveredOutbound({
        channelType: attempt.message.channel_type,
        platformId: attempt.message.platform_id,
        threadId: attempt.message.thread_id,
        platformMsgId: platformMessageId,
        text: args.cache.text,
        messageId: attempt.message.id,
        session,
      });
    }
  };

  const sendFollowUp: DeliveryAttemptCompletion['sendFollowUp'] = async (message) => {
    if (args.outcome === 'captured') return args.finalPlatformMessageId;
    if (!getDeliveryAdapter() || !attempt.message.channel_type || !attempt.message.platform_id) {
      throw new Error(`delivery policy follow-up has no channel destination for ${attempt.message.id}`);
    }
    return (
      (await deliverThroughConfiguredAdapter(
        attempt.admission,
        attempt.message.channel_type,
        attempt.message.platform_id,
        attempt.message.thread_id,
        message.kind,
        JSON.stringify(message.content),
        undefined,
      )) ?? null
    );
  };

  try {
    await attempt.policy.completeAttempt({
      message: attempt.message,
      session,
      state: attempt.state,
      attempt: {
        outcome: args.outcome,
        firstPlatformMessageId: args.firstPlatformMessageId,
        finalPlatformMessageId: args.finalPlatformMessageId,
        error: args.error,
        errorSummary: args.errorSummary,
        markDeliveredOnce,
        sendFollowUp,
      },
    });
  } catch (err) {
    if (markedDelivered) {
      log.warn('Delivery policy follow-up failed after the main receipt was committed', {
        messageId: attempt.message.id,
        componentId: attempt.policy.componentId,
        err,
      });
      return true;
    }
    throw err;
  }

  if ((args.outcome === 'accepted' || args.outcome === 'captured') && !markedDelivered) {
    throw new Error(`delivery policy did not commit the receipt for ${attempt.message.id}`);
  }
  return markedDelivered;
}

function cacheDeliveredOutbound(args: {
  channelType: string;
  platformId: string;
  threadId: string | null;
  platformMsgId: string;
  text: string;
  messageId: string;
  session: Session;
}): void {
  try {
    upsertCachedMessage({
      channel_type: args.channelType,
      platform_id: args.platformId,
      thread_id: args.threadId,
      platform_message_id: args.platformMsgId,
      sender: 'Claw',
      text: args.text,
      direction: 'outbound',
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    log.warn('Failed to cache delivered outbound message', {
      messageId: args.messageId,
      sessionId: args.session.id,
      agentGroupId: args.session.agent_group_id,
      platformMsgId: args.platformMsgId,
      err,
    });
  }
}

export async function completeSkippedDeliveryPolicyAttempt(args: {
  attempt: DeliveryPolicyAttemptContext;
  stageResult: Extract<DeliveryPolicyStageResult, { decision: 'skip' }>;
  session: Session;
  captureToken: string | null;
}): Promise<DeliveryMessageResult> {
  const captured =
    args.captureToken !== null && args.stageResult.capture === 'use' && args.stageResult.platformMessageId === null;
  const platformMsgId = captured
    ? `inject-test:${args.captureToken}`
    : (args.stageResult.platformMessageId ?? undefined);
  const outcome = captured ? 'captured' : 'accepted';
  const markedDelivered = await completeDeliveryPolicyAttempt({
    attempt: args.attempt,
    session: args.session,
    outcome,
    firstPlatformMessageId: platformMsgId ?? null,
    finalPlatformMessageId: platformMsgId ?? null,
  });
  return {
    platformMsgId,
    finalPlatformMsgId: platformMsgId,
    markedDelivered,
    visible: args.stageResult.visible,
    outcome,
    policyAttempt: args.attempt,
  };
}

export function internalDeliveryResult(): DeliveryMessageResult {
  return {
    platformMsgId: undefined,
    finalPlatformMsgId: undefined,
    markedDelivered: false,
    visible: true,
    outcome: 'accepted',
    policyAttempt: null,
  };
}
