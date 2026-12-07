import { usageRecordOutboundKind } from './delivery-usage-record.js';
import type { ChannelOutboundKind, OutboundKindHandler } from '../../shared/contracts/host-service.js';
import { markDeliveryRetrying } from '../../shared/db/session-db.js';
import {
  completeDeliveryPolicyAttempt,
  completeSkippedDeliveryPolicyAttempt,
  deliverThroughConfiguredAdapter,
  runDeliveryPolicyStage,
  withSessionInboundDb,
  type DeliveryMessageAdmission,
  type DeliveryMessageResult,
  type DeliveryPolicyAttemptContext,
} from './delivery-policy-runtime.js';
import { nextRetryIso } from './delivery-retry.js';
import type { Session } from '../../shared/types.js';

let outboundKinds: ReadonlyMap<string, OutboundKindHandler> = new Map([
  [usageRecordOutboundKind.kind, usageRecordOutboundKind],
]);

export function installOutboundKinds(handlers: readonly OutboundKindHandler[]): void {
  const byKind = new Map<string, OutboundKindHandler>([[usageRecordOutboundKind.kind, usageRecordOutboundKind]]);
  for (const handler of handlers) {
    if (byKind.has(handler.kind)) throw new Error(`Duplicate outbound kind: ${handler.kind}`);
    byKind.set(handler.kind, handler);
  }
  outboundKinds = byKind;
}

let channelOutboundKinds: ReadonlyMap<string, ChannelOutboundKind> = new Map();

export function installChannelOutboundKinds(kinds: readonly ChannelOutboundKind[]): void {
  const byKind = new Map<string, ChannelOutboundKind>();
  for (const kind of kinds) {
    if (byKind.has(kind.kind)) throw new Error(`Duplicate channel outbound kind: ${kind.kind}`);
    byKind.set(kind.kind, kind);
  }
  channelOutboundKinds = byKind;
}

export async function settleExtensionOutboundKind(
  msg: { id: string; kind: string; content: string },
  session: Pick<Session, 'id' | 'agent_group_id'>,
  priorAttempts: number,
): Promise<boolean> {
  const kindHandler = outboundKinds.get(msg.kind);
  if (!kindHandler) return false;
  await kindHandler.handle(
    { id: msg.id, kind: msg.kind, content: msg.content },
    {
      agentGroupId: session.agent_group_id,
      sessionId: session.id,
      attempts: priorAttempts,
      scheduleRetry: async (lastError) => {
        const attempts = priorAttempts + 1;
        const nextAttemptAt = nextRetryIso(new Date(), attempts);
        await withSessionInboundDb(session.agent_group_id, session.id, (inDb) => {
          markDeliveryRetrying(inDb, { messageOutId: msg.id, attempts, nextAttemptAt, lastError });
        });
        return { attempts, nextAttemptAt };
      },
    },
    (fn) => withSessionInboundDb(session.agent_group_id, session.id, fn),
  );
  return true;
}

export async function deliverChannelOutboundKind(args: {
  msg: { id: string; kind: string; channel_type: string; platform_id: string; thread_id: string | null };
  session: Session;
  policyAttempt: DeliveryPolicyAttemptContext;
  captureToken: string | null;
  admission: DeliveryMessageAdmission;
}): Promise<DeliveryMessageResult | null> {
  const { msg, session, policyAttempt, captureToken, admission } = args;
  const channelKind = channelOutboundKinds.get(msg.kind);
  if (!channelKind) return null;
  const sendResult = await runDeliveryPolicyStage(policyAttempt, 'beforeChannelSend', session);
  const content = policyAttempt.message.content;
  if (sendResult.decision === 'skip') {
    return completeSkippedDeliveryPolicyAttempt({
      attempt: policyAttempt,
      stageResult: sendResult,
      session,
      captureToken,
    });
  }
  if (channelKind.skipChannelTypes?.includes(msg.channel_type)) {
    const markedDelivered = await completeDeliveryPolicyAttempt({
      attempt: policyAttempt,
      session,
      outcome: 'accepted',
      firstPlatformMessageId: null,
      finalPlatformMessageId: null,
    });
    return {
      platformMsgId: undefined,
      finalPlatformMsgId: undefined,
      markedDelivered,
      visible: true,
      outcome: 'accepted',
      policyAttempt,
    };
  }
  const rendered = await channelKind.render(content, {
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    messageId: msg.id,
  });
  const platformMessageId = await deliverThroughConfiguredAdapter(
    admission,
    msg.channel_type,
    msg.platform_id,
    msg.thread_id,
    msg.kind,
    JSON.stringify({ text: rendered.text }),
    rendered.files.map((file) => ({ ...file })),
  );
  const markedDelivered = await completeDeliveryPolicyAttempt({
    attempt: policyAttempt,
    session,
    outcome: 'accepted',
    firstPlatformMessageId: platformMessageId ?? null,
    finalPlatformMessageId: platformMessageId ?? null,
    cache: { text: rendered.text },
  });
  return {
    platformMsgId: platformMessageId,
    finalPlatformMsgId: platformMessageId,
    markedDelivered,
    visible: true,
    outcome: 'accepted',
    policyAttempt,
  };
}
