import fs from 'fs';
import type {
  InboundInterceptorContext,
  InterceptorTaskDelivery,
  RouterExtensions,
} from '../shared/contracts/router-extension.js';
import { requestWake } from './container/request-wake.js';
import { requestPromptDelivery } from './delivery/delivery-prompt.js';
import { startTypingRefresh, stopTypingRefresh } from './typing/typing-refresh.js';
import { getChannelAdapter } from '../shared/channels/channel-registry.js';
import {
  buildCanonicalInboundEnvelope,
  isCanonicalInboundEnvelope,
  type CanonicalInboundEnvelope,
} from '../shared/channels/canonical-message.js';
import { resolveReplyContext, type RawReplyProjection } from '../shared/channels/reply-resolver.js';
import type { HostCommand, HostCommandContext } from '../shared/contracts/host-command.js';
import { findHostCommand, gateCommand, PERMISSION_DENIED_TEXT } from '../shared/host-ops/command-gate.js';
import { getAgentGroup, setAgentGroupArchived } from '../shared/db/agent-groups.js';
import { recordAuditEvent } from '../shared/db/audit-events.js';
import { recordDroppedMessage } from '../shared/db/dropped-messages.js';
import {
  getLogicalChannelForBinding,
  hasLogicalChannelBindingsForEndpoint,
  upsertLogicalChannel,
} from '../shared/db/logical-channels.js';
import { getCachedMessage, upsertCachedMessage } from '../shared/db/message-cache.js';
import {
  createMessagingGroup,
  getMessagingGroupAgents,
  getMessagingGroupWithAgentCount,
} from '../shared/db/messaging-groups.js';
import { getRuntimeEvents, recordRuntimeEvent } from '../shared/db/runtime-events.js';
import { migrateDeliveredTable } from '../shared/db/session-db.js';
import { findSessionForAgent, getActiveSessions } from '../shared/db/sessions.js';
import { log } from '../shared/log.js';
import {
  resolveLogicalChannelSession,
  resolveSession,
  writeSessionMessage,
  writeSessionRouting,
  writeOutboundDirect,
  inboundDbPath,
  openInboundDb as openSessionInboundDb,
  openOutboundDb as openSessionOutboundDb,
} from './session/session-manager.js';
import { enrichInbound } from './inbound/inbound-enrichment.js';
import { storeInboundDocuments } from './inbound/inbound-documents.js';
import { getSession } from '../shared/db/sessions.js';
import type { AgentGroup, LogicalChannel, MessagingGroup, MessagingGroupAgent, Session } from '../shared/types.js';
import type { LogicalChannelRequestOutcome, RouterPolicies } from '../shared/contracts/router-policy.js';
import type { RuntimeEventDetail } from '../shared/contracts/shared/runtime-event-kinds.js';

import { useRuntimeHandler } from './use-runtime-command.js';
import { checkAccess, checkSenderScope } from './permissions/access-gate.js';
import { extractAndUpsertUser } from './permissions/sender.js';
import type { ChannelAdapter, DeliveryAddress, InboundEvent } from '../shared/channels/adapter.js';
import { newId } from '../shared/contracts/shared/ids.js';
import { idemKey } from '../shared/db/inbound-journal.js';
import { discardInboundTextCopy, recordInboundCopySession } from '../shared/db/inbound-text-copies.js';

function generateId(): string {
  return newId('msg');
}

function inferIsGroup(channelType: string, platformId: string, threadId: string | null): 0 | 1 {
  if (channelType === 'telegram') {
    const id = platformId.split(':').pop() ?? '';
    return id.startsWith('-') ? 1 : 0;
  }
  return threadId !== null ? 1 : 0;
}

let routerPolicies: Readonly<RouterPolicies> = Object.freeze({});

export function installRouterPolicies(policies: Readonly<RouterPolicies>): void {
  routerPolicies = policies;
}

export function clearRouterPoliciesForTest(): void {
  routerPolicies = Object.freeze({});
}

let routerExtensions: RouterExtensions = Object.freeze({
  interceptors: Object.freeze([]),
});

export function installRouterExtensions(extensions: RouterExtensions): void {
  routerExtensions = extensions;
}

export { installInboundEnrichment } from './inbound/inbound-enrichment.js';

function safeParseContent(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : { text: String(parsed) };
  } catch {
    return { text: raw };
  }
}

const topicHostCommand: HostCommand = {
  name: '/topic',
  adminOnly: true,
  scope: 'messaging-group',
  async handle(ctx) {
    if (routerPolicies.logicalChannelRequestGate) {
      await routerPolicies.logicalChannelRequestGate(ctx.messagingGroup, ctx.event, 'manage');
    } else {
      log.warn('/topic ignored — logical-channel request gate is not registered', {
        messagingGroupId: ctx.messagingGroup.id,
        channelType: ctx.event.channelType,
        platformId: ctx.event.platformId,
        threadId: ctx.event.threadId,
      });
    }
  },
};

const useRuntimeHostCommand: HostCommand = {
  name: '/use_runtime',
  aliases: ['/use-runtime'],
  adminOnly: true,
  handle: (ctx) => useRuntimeHandler(ctx),
};

export const routerHostCommands: readonly HostCommand[] = Object.freeze([topicHostCommand, useRuntimeHostCommand]);

async function dispatchHostCommand(input: {
  text: string;
  agentGroup: AgentGroup;
  messagingGroup: MessagingGroup;
  event: InboundEvent;
  userId: string | null;
  resolveSession: () => Session;
}): Promise<HostCommand | null> {
  const found = findHostCommand(input.text);
  if (!found) return null;
  let session: Session | undefined;
  const sessionOf = (): Session => (session ??= input.resolveSession());
  const deliveryAddress = deliveryAddrFor(input.event);
  const context: HostCommandContext = {
    command: found.parsed.command,
    args: found.parsed.args,
    agentGroup: input.agentGroup,
    messagingGroup: input.messagingGroup,
    event: input.event,
    userId: input.userId,
    deliveryAddress,
    session: sessionOf,
    reply(text, idPrefix) {
      writeOutboundDirect(input.agentGroup.id, sessionOf().id, {
        id: newId(idPrefix),
        kind: 'chat',
        platformId: deliveryAddress.platformId,
        channelType: deliveryAddress.channelType,
        threadId: deliveryAddress.threadId,
        inReplyTo: input.event.message.id,
        content: JSON.stringify({ text, host_command_reply: true }),
      });
      requestPromptDelivery(sessionOf().id);
    },
  };
  try {
    await found.command.handle(context);
  } catch (err) {
    log.warn('Host command failed', { command: found.parsed.command, agentGroupId: input.agentGroup.id, err });
    const reason = err instanceof Error ? err.message : String(err);
    context.reply(`命令 ${found.parsed.command} 没有执行成功：${reason}`, 'host-command-err');
  }
  return found.command;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | null {
  const value = record?.[key];
  return typeof value === 'string' ? value : null;
}

function topicNameFromContent(record: Record<string, unknown>): string | null {
  for (const key of ['topicName', 'threadName', 'title']) {
    const value = stringField(record, key);
    if (value && value.trim()) return value.trim();
  }
  return null;
}

function objectField(record: Record<string, unknown> | undefined, key: string): Record<string, unknown> | undefined {
  const value = record?.[key];
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function textFromContent(content: Record<string, unknown>): string {
  return stringField(content, 'text') ?? '';
}

function senderNameFromContent(content: Record<string, unknown>): string | null {
  const sender = content.sender;
  if (typeof sender === 'string') return sender;
  if (typeof sender === 'object' && sender !== null) {
    const canonicalSender = sender as Record<string, unknown>;
    return stringField(canonicalSender, 'display_name') ?? stringField(canonicalSender, 'displayName');
  }

  const author = objectField(content, 'author');
  return (
    stringField(content, 'senderName') ??
    stringField(author, 'fullName') ??
    stringField(author, 'userName') ??
    stringField(author, 'username')
  );
}

function senderIdFromContent(
  event: InboundEvent,
  content: Record<string, unknown>,
  resolvedUserId: string | null,
): string | null {
  if (resolvedUserId) return resolvedUserId;

  const author = objectField(content, 'author');
  const raw = stringField(content, 'senderId') ?? stringField(author, 'userId');
  if (!raw) return null;
  return raw.includes(':') ? raw : `${event.channelType}:${raw}`;
}

function senderIsBotFromContent(content: Record<string, unknown>): boolean {
  const sender = objectField(content, 'sender');
  const author = objectField(content, 'author');
  return sender?.is_bot === true || sender?.isBot === true || author?.isBot === true || author?.bot === true;
}

function replyProjectionFromContent(content: Record<string, unknown>): RawReplyProjection | null {
  const replyTo = objectField(content, 'replyTo');
  if (!replyTo) return null;
  return {
    id: stringField(replyTo, 'id') ?? undefined,
    text: stringField(replyTo, 'text') ?? undefined,
    sender: stringField(replyTo, 'sender') ?? undefined,
  };
}

function replyPlatformMessageIdFromEvent(event: InboundEvent): string | null {
  const projection = replyProjectionFromContent(safeParseContent(event.message.content));
  const id = projection?.id?.trim();
  return id && id.length > 0 ? id : null;
}

function deliveryAddrFor(event: InboundEvent): DeliveryAddress {
  return event.replyTo ?? { channelType: event.channelType, platformId: event.platformId, threadId: event.threadId };
}

function effectiveSessionMode(
  baseMode: 'shared' | 'per-thread' | 'agent-shared',
  supportsThreads: boolean,
  isGroup: number,
): 'shared' | 'per-thread' | 'agent-shared' {
  return supportsThreads && baseMode !== 'agent-shared' && isGroup !== 0 ? 'per-thread' : baseMode;
}

function resolveAgentSession(
  agent: MessagingGroupAgent,
  mg: MessagingGroup,
  event: InboundEvent,
  adapterSupportsThreads: boolean,
): { session: Session; created: boolean } {
  const sessionMode = effectiveSessionMode(agent.session_mode, adapterSupportsThreads, mg.is_group);
  return resolveSession(agent.agent_group_id, mg.id, event.threadId, sessionMode);
}

function attachmentsFromContent(content: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(content.attachments)
    ? content.attachments.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    : [];
}

function canonicalInboundForEvent(event: InboundEvent, userId: string | null): CanonicalInboundEnvelope {
  const content = safeParseContent(event.message.content);
  if (isCanonicalInboundEnvelope(content)) return content;

  const reply = resolveReplyContext({
    channelType: event.channelType,
    platformId: event.platformId,
    threadId: event.threadId,
    rawReply: replyProjectionFromContent(content),
    lookupCache: ({ platformMessageId }) =>
      getCachedMessage({
        channel_type: event.channelType,
        platform_id: event.platformId,
        thread_id: event.threadId,
        platform_message_id: platformMessageId,
      }),
  });

  return buildCanonicalInboundEnvelope({
    channelType: event.channelType,
    platformId: event.platformId,
    threadId: event.threadId,
    messageId: event.message.id,
    timestamp: event.message.timestamp,
    sender: {
      userId: senderIdFromContent(event, content, userId),
      displayName: senderNameFromContent(content),
      isBot: senderIsBotFromContent(content),
    },
    text: textFromContent(content),
    reply,
    attachments: attachmentsFromContent(content),
    diagnostics: [],
  });
}

export async function writeCanonicalSessionMessage(input: {
  agentGroupId: string;
  sessionId: string;
  messageId: string;
  event: InboundEvent;
  userId: string | null;
  deliveryAddr: { channelType: string; platformId: string; threadId: string | null };
  trigger: 0 | 1;
  origin?: string;
}): Promise<boolean> {
  const canonical = canonicalInboundForEvent(input.event, input.userId);
  if (input.origin) canonical.origin = input.origin;

  const enriched = await enrichInbound(
    { text: canonical.text, hints: {}, documents: [] },
    {
      agentGroupId: input.agentGroupId,
      sessionId: input.sessionId,
      messageId: input.messageId,
      source: {
        channelType: canonical.platform.channel_type,
        platformId: canonical.platform.platform_id,
        threadId: canonical.platform.thread_id,
        messageId: canonical.platform.message_id,
      },
      attachments: canonical.attachments,
    },
  );
  canonical.text = enriched.text;
  storeInboundDocuments(input.agentGroupId, input.sessionId, enriched.documents);
  for (const [name, value] of Object.entries(enriched.hints)) {
    if (name in canonical) {
      log.warn('Inbound hint refused: the envelope already has this field', { name, messageId: input.messageId });
      continue;
    }
    (canonical as unknown as Record<string, unknown>)[name] = value;
  }

  const created = writeSessionMessage(input.agentGroupId, input.sessionId, {
    id: input.messageId,
    kind: input.event.message.kind,
    timestamp: input.event.message.timestamp,
    platformId: input.deliveryAddr.platformId,
    channelType: input.deliveryAddr.channelType,
    threadId: input.deliveryAddr.threadId,
    content: JSON.stringify(canonical),
    trigger: input.trigger,
    authenticatedActorUserId: input.trigger === 1 ? input.userId : null,
  });

  writeSessionRouting(input.agentGroupId, input.sessionId);
  if (!input.origin) recordInboundCopySession(idemKey(input.event), { ...input, sessionMessageId: input.messageId });

  if (!input.origin) {
    upsertCachedMessage({
      channel_type: input.event.channelType,
      platform_id: input.event.platformId,
      thread_id: input.event.threadId,
      platform_message_id: input.event.message.id,
      sender: canonical.sender.display_name,
      text: canonical.text,
      direction: 'inbound',
      timestamp: input.event.message.timestamp,
    });
  }
  return created;
}

async function gateAndDispatchCommand(input: {
  branch: 'reply-target' | 'logical-channel' | 'fan-out';
  event: InboundEvent;
  userId: string | null;
  agentGroup: AgentGroup;
  messagingGroup: MessagingGroup;
  text: string;
  knownSessionId?: string;
  resolveSession: () => Session;
}): Promise<'filtered' | 'denied' | HostCommand | null> {
  const { event, userId, agentGroup, messagingGroup: mg, branch } = input;
  if (event.message.kind !== 'chat' && event.message.kind !== 'chat-sdk') return null;
  const gate = gateCommand(event.message.content, userId, agentGroup.id);
  if (gate.action === 'filter') {
    log.info('Filtered command dropped by gate', {
      agentGroupId: agentGroup.id,
      command: gate.command,
      userId,
      branch,
      messagingGroupId: mg.id,
      channelType: event.channelType,
    });
    recordRuntimeEvent({
      severity: 'info',
      summary: `Routing dropped (gate-filtered, ${branch})`,
      agentGroupId: agentGroup.id,
      ...(input.knownSessionId ? { sessionId: input.knownSessionId } : {}),
      detail: {
        kind: 'routing.dropped',
        reason: 'gate-filtered',
        messagingGroupId: mg.id,
        channelType: event.channelType,
        platformId: event.platformId,
        threadId: event.threadId ?? undefined,
      },
    });
    return 'filtered';
  }
  if (gate.action === 'deny') {
    const denySession = input.resolveSession();
    const deliveryAddr = deliveryAddrFor(event);
    writeOutboundDirect(denySession.agent_group_id, denySession.id, {
      id: newId('deny'),
      kind: 'chat',
      platformId: deliveryAddr.platformId,
      channelType: deliveryAddr.channelType,
      threadId: deliveryAddr.threadId,
      content: JSON.stringify({ text: PERMISSION_DENIED_TEXT }),
    });
    requestPromptDelivery(denySession.id);
    log.info('Admin command denied by gate', { command: gate.command, userId, agentGroupId: agentGroup.id });
    return 'denied';
  }
  return dispatchHostCommand({
    text: input.text,
    agentGroup,
    messagingGroup: mg,
    event,
    userId,
    resolveSession: input.resolveSession,
  });
}

async function runInterceptors(
  input: {
    agentGroup: AgentGroup;
    event: InboundEvent;
    userId: string | null;
    resolveSession: () => Session;
  } & ({ branch: 'reply-target'; session: Session } | { branch: 'logical-channel' | 'fan-out'; session: null }),
): Promise<boolean> {
  const interceptors = routerExtensions.interceptors.filter((entry) => entry.branches.includes(input.branch));
  if (interceptors.length === 0) return false;
  const { agentGroup, event, userId } = input;
  const base = {
    agentGroup,
    event,
    text: textFromContent(safeParseContent(event.message.content)),
    userId,
    quotedPlatformMessageId: replyPlatformMessageIdFromEvent(event),
    deliveryAddress: deliveryAddrFor(event),
  };
  const ctx: InboundInterceptorContext =
    input.branch === 'reply-target'
      ? { ...base, branch: input.branch, session: input.session }
      : { ...base, branch: input.branch, session: null };
  for (const interceptor of interceptors) {
    const result = await interceptor.intercept(ctx);
    if (!result.handled) continue;
    if (result.deliverTask) {
      await deliverInterceptorTask({
        session: input.resolveSession(),
        agentGroup,
        event,
        delivery: result.deliverTask,
        interceptor: `${interceptor.componentId}/${interceptor.name}`,
      });
    }
    return true;
  }
  return false;
}

function recordUnboundTopicOutcome(
  outcome: LogicalChannelRequestOutcome | { status: 'not-asked'; reason: 'gate-failed' },
  detail: Extract<RuntimeEventDetail, { kind: 'routing.dropped' }>,
): void {
  const held = outcome.status !== 'not-asked';
  recordRuntimeEvent({
    severity: held ? 'info' : 'warn',
    summary: held
      ? `Routing held (no-binding, owner binding card ${outcome.status === 'asked' ? 'sent' : 'already pending'})`
      : `Routing dropped (no-binding, logical-channel; owner not asked: ${outcome.reason})`,
    detail,
  });
}

export async function routeInbound(event: InboundEvent): Promise<void> {
  const copyKey = idemKey(event);
  const adapter = getChannelAdapter(event.channelType);
  if (adapter && !adapter.supportsThreads) {
    event = { ...event, threadId: null };
  }

  const isMention = event.message.isMention === true;

  const found = getMessagingGroupWithAgentCount(event.channelType, event.platformId);

  let mg: MessagingGroup;
  let agentCount: number;
  if (!found) {
    if (!isMention) {
      discardInboundTextCopy(copyKey);
      return;
    }
    const mgId = newId('mg');
    mg = {
      id: mgId,
      channel_type: event.channelType,
      platform_id: event.platformId,
      name: null,
      is_group: inferIsGroup(event.channelType, event.platformId, event.threadId),
      unknown_sender_policy: 'request_approval',
      denied_at: null,
      created_at: new Date().toISOString(),
    };
    createMessagingGroup(mg);
    log.info('Auto-created messaging group', {
      id: mgId,
      channelType: event.channelType,
      platformId: event.platformId,
    });
    agentCount = 0;
  } else {
    mg = found.mg;
    agentCount = found.agentCount;
    if (mg.disabled_at) {
      log.debug('Message dropped — channel is disabled', {
        messagingGroupId: mg.id,
        channelType: event.channelType,
        platformId: event.platformId,
        disabledAt: mg.disabled_at,
      });
      return;
    }
  }

  const replyTargetSession = findSessionForDeliveredReply(event);
  if (replyTargetSession) {
    const userId: string | null = extractAndUpsertUser(event);
    const agentGroup = getAgentGroup(replyTargetSession.agent_group_id);
    if (!agentGroup) {
      const parsed = safeParseContent(event.message.content);
      recordDroppedMessage({
        channel_type: event.channelType,
        platform_id: event.platformId,
        user_id: userId,
        sender_name: senderNameFromContent(parsed),
        reason: 'reply_target_agent_missing',
        messaging_group_id: mg.id,
        agent_group_id: replyTargetSession.agent_group_id,
      });
      log.warn('Reply target agent group is missing', {
        sessionId: replyTargetSession.id,
        agentGroupId: replyTargetSession.agent_group_id,
      });
      return;
    }

    const accessOk = checkAccess(event, userId, mg, agentGroup.id).allowed;
    if (!accessOk) return;

    const command = await gateAndDispatchCommand({
      branch: 'reply-target',
      event,
      userId,
      agentGroup,
      messagingGroup: mg,
      text: textFromContent(safeParseContent(event.message.content)),
      knownSessionId: replyTargetSession.id,
      resolveSession: () => replyTargetSession,
    });
    if (command) return;

    const intercepted = await runInterceptors({
      branch: 'reply-target',
      session: replyTargetSession,
      agentGroup,
      event,
      userId,
      resolveSession: () => replyTargetSession,
    });
    if (intercepted) return;

    await deliverToReplyTargetSession(replyTargetSession, agentGroup, event, userId);
    return;
  }

  const logicalMatch = getLogicalChannelForBinding(event.channelType, event.platformId, event.threadId);
  if (logicalMatch) {
    const topicName = topicNameFromContent(safeParseContent(event.message.content));
    if (topicName && topicName !== logicalMatch.channel.name) {
      upsertLogicalChannel({ ...logicalMatch.channel, name: topicName });
      log.info('Updated logical channel name from topic title', {
        logicalChannelId: logicalMatch.channel.id,
        name: topicName,
      });
    }

    const userId: string | null = extractAndUpsertUser(event);
    const agentGroup = getAgentGroup(logicalMatch.channel.agent_group_id);
    if (!agentGroup) {
      const parsed = safeParseContent(event.message.content);
      recordDroppedMessage({
        channel_type: event.channelType,
        platform_id: event.platformId,
        user_id: userId,
        sender_name: senderNameFromContent(parsed),
        reason: 'logical_channel_agent_missing',
        messaging_group_id: mg.id,
        agent_group_id: logicalMatch.channel.agent_group_id,
      });
      log.warn('Logical channel target agent group is missing', {
        logicalChannelId: logicalMatch.channel.id,
        agentGroupId: logicalMatch.channel.agent_group_id,
      });
      return;
    }

    const accessOk = checkAccess(event, userId, mg, agentGroup.id).allowed;
    if (!accessOk) return;

    const command = await gateAndDispatchCommand({
      branch: 'logical-channel',
      event,
      userId,
      agentGroup,
      messagingGroup: mg,
      text: textFromContent(safeParseContent(event.message.content)),
      resolveSession: () =>
        resolveLogicalChannelSession(agentGroup.id, logicalMatch.channel.id, mg.id, event.threadId).session,
    });
    if (command) return;

    const intercepted = await runInterceptors({
      branch: 'logical-channel',
      session: null,
      agentGroup,
      event,
      userId,
      resolveSession: () =>
        resolveLogicalChannelSession(agentGroup.id, logicalMatch.channel.id, mg.id, event.threadId).session,
    });
    if (intercepted) return;

    await deliverToLogicalChannel(logicalMatch.channel, agentGroup, mg, event, userId, adapter);
    return;
  }

  if (hasLogicalChannelBindingsForEndpoint(event.channelType, event.platformId)) {
    if (isMention) {
      const parsed = safeParseContent(event.message.content);
      recordDroppedMessage({
        channel_type: event.channelType,
        platform_id: event.platformId,
        user_id: null,
        sender_name: senderNameFromContent(parsed),
        reason: 'no_logical_channel_binding',
        messaging_group_id: mg.id,
        agent_group_id: null,
      });
      log.warn('MESSAGE DROPPED — logical-channel endpoint has no binding for this thread', {
        messagingGroupId: mg.id,
        channelType: event.channelType,
        platformId: event.platformId,
        threadId: event.threadId,
      });
      const droppedDetail = {
        kind: 'routing.dropped' as const,
        reason: 'no-binding' as const,
        messagingGroupId: mg.id,
        channelType: event.channelType,
        platformId: event.platformId,
        threadId: event.threadId ?? undefined,
      };
      if (routerPolicies.logicalChannelRequestGate) {
        void routerPolicies
          .logicalChannelRequestGate(mg, event)
          .then(
            (outcome) => recordUnboundTopicOutcome(outcome, droppedDetail),
            (err) => {
              log.error('Logical-channel request gate threw', {
                messagingGroupId: mg.id,
                channelType: event.channelType,
                platformId: event.platformId,
                threadId: event.threadId,
                err,
              });
              recordUnboundTopicOutcome({ status: 'not-asked', reason: 'gate-failed' }, droppedDetail);
            },
          )
          .catch((err) =>
            log.error('Recording the unbound-topic routing outcome failed', { messagingGroupId: mg.id, err }),
          );
      } else {
        recordRuntimeEvent({
          severity: 'warn',
          summary: 'Routing dropped (no-binding, logical-channel)',
          detail: droppedDetail,
        });
      }
    }
    return;
  }

  if (agentCount === 0) {
    discardInboundTextCopy(copyKey);
    if (!isMention) return;
    if (mg.denied_at) {
      recordDroppedMessage({
        channel_type: event.channelType,
        platform_id: event.platformId,
        user_id: null,
        sender_name: senderNameFromContent(safeParseContent(event.message.content)),
        reason: 'denied_by_owner',
        messaging_group_id: mg.id,
        agent_group_id: null,
      });
      return;
    }

    const parsed = safeParseContent(event.message.content);
    recordDroppedMessage({
      channel_type: event.channelType,
      platform_id: event.platformId,
      user_id: null,
      sender_name: senderNameFromContent(parsed),
      reason: 'no_agent_wired',
      messaging_group_id: mg.id,
      agent_group_id: null,
    });

    if (routerPolicies.channelRequestGate) {
      void routerPolicies.channelRequestGate(mg, event).catch((err) =>
        log.error('Channel-request gate threw', {
          messagingGroupId: mg.id,
          channelType: event.channelType,
          platformId: event.platformId,
          threadId: event.threadId,
          err,
        }),
      );
    } else {
      log.warn('MESSAGE DROPPED — no agent groups wired and no channel-request gate registered', {
        messagingGroupId: mg.id,
        channelType: event.channelType,
        platformId: event.platformId,
      });
      recordRuntimeEvent({
        severity: 'warn',
        summary: 'Routing dropped (no-binding, no agent wired)',
        detail: {
          kind: 'routing.dropped',
          reason: 'no-binding',
          messagingGroupId: mg.id,
          channelType: event.channelType,
          platformId: event.platformId,
          threadId: event.threadId ?? undefined,
        },
      });
    }
    return;
  }

  const userId: string | null = extractAndUpsertUser(event);

  const agents = getMessagingGroupAgents(mg.id);

  const parsed = safeParseContent(event.message.content);
  const messageText = textFromContent(parsed);

  let engagedCount = 0;
  let accumulatedCount = 0;
  let subscribed = false;

  for (const agent of agents) {
    const agentGroup = getAgentGroup(agent.agent_group_id);
    if (!agentGroup) continue;

    const engages = evaluateEngage(agent, messageText, isMention, mg, event.threadId);

    const accessOk = engages && checkAccess(event, userId, mg, agent.agent_group_id).allowed;
    const scopeOk = engages && checkSenderScope(event, userId, mg, agent).allowed;

    if (engages && accessOk && scopeOk) {
      const command = await gateAndDispatchCommand({
        branch: 'fan-out',
        event,
        userId,
        agentGroup,
        messagingGroup: mg,
        text: messageText,
        resolveSession: () => resolveAgentSession(agent, mg, event, adapter?.supportsThreads === true).session,
      });
      if (command === 'filtered' || command === 'denied') continue;
      if (command?.scope === 'messaging-group') return;
      if (command) {
        engagedCount++;
        continue;
      }
      const intercepted = await runInterceptors({
        branch: 'fan-out',
        session: null,
        agentGroup,
        event,
        userId,
        resolveSession: () => resolveAgentSession(agent, mg, event, adapter?.supportsThreads === true).session,
      });
      if (intercepted) {
        engagedCount++;
        continue;
      }
    }

    if (engages && accessOk && scopeOk) {
      await deliverToAgent(agent, agentGroup, mg, event, userId, adapter?.supportsThreads === true, true);
      engagedCount++;

      if (
        !subscribed &&
        agent.engage_mode === 'mention-sticky' &&
        adapter?.supportsThreads &&
        adapter.subscribe &&
        event.threadId !== null &&
        mg.is_group !== 0
      ) {
        subscribed = true;
        void adapter.subscribe(event.platformId, event.threadId).catch((err) => {
          log.warn('adapter.subscribe failed', { channelType: event.channelType, threadId: event.threadId, err });
          recordRuntimeEvent({
            severity: 'error',
            summary: 'Adapter subscribe failed (fan-out)',
            agentGroupId: agent.agent_group_id,
            detail: {
              kind: 'routing.adapter-failed',
              channelType: event.channelType,
              threadId: event.threadId ?? undefined,
              op: 'subscribe',
              error: err instanceof Error ? err.message : String(err),
            },
          });
        });
      }
    } else if (agent.ignored_message_policy === 'accumulate' && !(engages && (!accessOk || !scopeOk))) {
      await deliverToAgent(agent, agentGroup, mg, event, userId, adapter?.supportsThreads === true, false);
      accumulatedCount++;
    } else {
      log.info('Message not engaged for agent (drop policy)', {
        agentGroupId: agent.agent_group_id,
        engage_mode: agent.engage_mode,
        engages,
        accessOk,
        scopeOk,
        messagingGroupId: mg.id,
        channelType: event.channelType,
        platformId: event.platformId,
        threadId: event.threadId,
        userId,
      });
      recordRuntimeEvent({
        severity: 'warn',
        summary: 'Routing dropped (not-engaged)',
        agentGroupId: agent.agent_group_id,
        detail: {
          kind: 'routing.dropped',
          reason: 'not-engaged',
          messagingGroupId: mg.id,
          channelType: event.channelType,
          platformId: event.platformId,
          threadId: event.threadId ?? undefined,
        },
      });
    }
  }

  if (engagedCount + accumulatedCount === 0) {
    recordDroppedMessage({
      channel_type: event.channelType,
      platform_id: event.platformId,
      user_id: userId,
      sender_name: senderNameFromContent(parsed),
      reason: 'no_agent_engaged',
      messaging_group_id: mg.id,
      agent_group_id: null,
    });
  }
}

function recordExpectedMissingReplyStore(session: Session): void {
  const history = getRuntimeEvents({
    sessionId: session.id,
    kinds: ['observability.snapshot-parse-error', 'observability.snapshot-source-checked'],
    limit: 100,
  });
  const checked = new Map<string, string>();
  const failures = new Map<string, string>();
  for (const row of history) {
    let detail: { source?: string; error?: string };
    try {
      detail = JSON.parse(row.detail_json);
    } catch {
      continue;
    }
    if (detail.source !== 'inbound' || typeof detail.error !== 'string') continue;
    if (row.kind === 'observability.snapshot-source-checked') {
      if (!checked.has(detail.error)) checked.set(detail.error, row.occurred_at);
    } else if (
      row.summary === 'Reply-target lookup failed to open session inbound.db' &&
      /directory does not exist|unable to open database file/i.test(detail.error)
    ) {
      if (!failures.has(detail.error)) failures.set(detail.error, row.occurred_at);
    }
  }
  for (const [error, occurredAt] of failures) {
    if ((checked.get(error) ?? '') >= occurredAt) continue;
    recordRuntimeEvent({
      severity: 'info',
      summary: '回复目标查找已确认会话收件库尚不存在',
      sessionId: session.id,
      agentGroupId: session.agent_group_id,
      detail: {
        kind: 'observability.snapshot-source-checked',
        source: 'inbound',
        error,
        result: 'absent-during-reply-lookup',
      },
    });
  }
}

export function reconcileReplyTargetStoreFailures(): void {
  for (const session of getActiveSessions()) {
    try {
      fs.statSync(inboundDbPath(session.agent_group_id, session.id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') recordExpectedMissingReplyStore(session);
    }
  }
}

function findSessionForDeliveredReply(event: InboundEvent): Session | undefined {
  const platformMessageId = replyPlatformMessageIdFromEvent(event);
  if (!platformMessageId) return undefined;

  for (const session of getActiveSessions()) {
    let inDb: ReturnType<typeof openSessionInboundDb> | null = null;
    let outDb: ReturnType<typeof openSessionOutboundDb> | null = null;

    try {
      try {
        fs.statSync(inboundDbPath(session.agent_group_id, session.id));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          recordExpectedMissingReplyStore(session);
          continue;
        }
        throw err;
      }
      inDb = openSessionInboundDb(session.agent_group_id, session.id);
      migrateDeliveredTable(inDb);
      const delivered = inDb
        .prepare(
          `SELECT message_out_id, channel_type, platform_id, thread_id
             FROM delivered
            WHERE platform_message_id = ?
              AND status = 'delivered'
            LIMIT 1`,
        )
        .get(platformMessageId) as
        | { message_out_id: string; channel_type: string | null; platform_id: string | null; thread_id: string | null }
        | undefined;
      if (!delivered) continue;

      if (delivered.channel_type || delivered.platform_id || delivered.thread_id) {
        if (
          delivered.channel_type === event.channelType &&
          delivered.platform_id === event.platformId &&
          delivered.thread_id === (event.threadId ?? null)
        ) {
          return session;
        }
        continue;
      }

      outDb = openSessionOutboundDb(session.agent_group_id, session.id);
      const outbound = outDb
        .prepare(
          `SELECT 1
             FROM messages_out
            WHERE id = ?
              AND channel_type = ?
              AND platform_id = ?
              AND ((? IS NULL AND thread_id IS NULL) OR thread_id = ?)
            LIMIT 1`,
        )
        .get(delivered.message_out_id, event.channelType, event.platformId, event.threadId, event.threadId);
      if (outbound) return session;
    } catch (err) {
      log.warn('Reply target lookup skipped session', {
        sessionId: session.id,
        agentGroupId: session.agent_group_id,
        err,
      });
      recordRuntimeEvent({
        severity: 'warn',
        summary: 'Reply-target lookup failed to open session inbound.db',
        agentGroupId: session.agent_group_id,
        sessionId: session.id,
        detail: {
          kind: 'observability.snapshot-parse-error',
          source: 'inbound',
          error: err instanceof Error ? err.message : String(err),
        },
      });
    } finally {
      outDb?.close();
      inDb?.close();
    }
  }

  return undefined;
}

export async function wakeWithTrace(
  session: Session,
  event: InboundEvent,
  target: { messageId: string; turnText: () => string },
  errorLabel: string,
): Promise<void> {
  startTypingRefresh(session.id, session.agent_group_id, event.channelType, event.platformId, event.threadId);
  const freshSession = getSession(session.id);
  if (!freshSession) return;
  let woke = false;
  try {
    woke = await requestWake(freshSession, 'inbound', target);
  } catch (err) {
    log.warn('Wake request failed (message stays pending for the sweep)', {
      sessionId: freshSession.id,
      errorLabel,
      err,
    });
  }
  if (!woke) stopTypingRefresh(freshSession.id);
}

export function maybeAutoUnarchiveOnInbound(agentGroup: AgentGroup): void {
  if (agentGroup.archived_at == null) return;
  const previousArchivedAt = agentGroup.archived_at;
  setAgentGroupArchived(agentGroup.id, null);
  agentGroup.archived_at = null;
  recordAuditEvent({
    actorKind: 'host',
    actorId: 'router-auto-unarchive',
    action: 'agent_group.auto_unarchive',
    status: 'succeeded',
    targetKind: 'agent_group',
    targetId: agentGroup.id,
    agentGroupId: agentGroup.id,
    summary: `Auto-unarchived "${agentGroup.name}" on inbound message.`,
    metadata: { reason: 'auto-unarchive-inbound', previousArchivedAt },
  });
  log.info('Auto-unarchived agent group on inbound message', { agentGroupId: agentGroup.id, previousArchivedAt });
}

async function deliverToReplyTargetSession(
  session: Session,
  agentGroup: AgentGroup,
  event: InboundEvent,
  userId: string | null,
): Promise<void> {
  maybeAutoUnarchiveOnInbound(agentGroup);
  const deliveryAddr = deliveryAddrFor(event);

  const replyTargetMessageId = messageIdForAgent(event.message.id, session.agent_group_id);
  await writeCanonicalSessionMessage({
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    messageId: replyTargetMessageId,
    event,
    userId,
    deliveryAddr,
    trigger: 1,
  });

  log.info('Message routed via delivered-reply target', {
    sessionId: session.id,
    agentGroup: session.agent_group_id,
    kind: event.message.kind,
    userId,
    agentGroupName: agentGroup.name,
  });

  await wakeWithTrace(
    session,
    event,
    {
      messageId: replyTargetMessageId,
      turnText: () => textFromContent(safeParseContent(event.message.content)),
    },
    'deliverToReplyTargetSession',
  );
}

async function deliverInterceptorTask(args: {
  session: Session;
  agentGroup: AgentGroup;
  event: InboundEvent;
  delivery: InterceptorTaskDelivery;
  interceptor: string;
}): Promise<void> {
  const { session, agentGroup, event, delivery, interceptor } = args;
  maybeAutoUnarchiveOnInbound(agentGroup);
  const taskId = messageIdForAgent(event.message.id, session.agent_group_id);

  const deliveryAddr = deliveryAddrFor(event);

  writeSessionMessage(session.agent_group_id, session.id, {
    id: taskId,
    kind: 'task',
    timestamp: event.message.timestamp,
    platformId: deliveryAddr.platformId,
    channelType: deliveryAddr.channelType,
    threadId: deliveryAddr.threadId,
    content: JSON.stringify({ kind: delivery.kind, prompt: delivery.prompt, ...delivery.content }),
    trigger: 1,
  });

  log.info('Interceptor task routed', {
    sessionId: session.id,
    agentGroup: session.agent_group_id,
    agentGroupName: agentGroup.name,
    taskKind: delivery.kind,
    interceptor,
    ...delivery.logContext,
  });

  await wakeWithTrace(
    session,
    event,
    { messageId: taskId, turnText: () => delivery.turnText },
    `interceptor:${interceptor}`,
  );
}

function evaluateEngage(
  agent: MessagingGroupAgent,
  text: string,
  isMention: boolean,
  mg: MessagingGroup,
  threadId: string | null,
): boolean {
  switch (agent.engage_mode) {
    case 'pattern': {
      const pat = agent.engage_pattern ?? '.';
      if (pat === '.') return true;
      try {
        return new RegExp(pat).test(text);
      } catch {
        return true;
      }
    }
    case 'mention':
      return isMention;
    case 'mention-sticky': {
      if (isMention) return true;
      if (mg.is_group === 0) return false;
      const existing = findSessionForAgent(agent.agent_group_id, mg.id, threadId);
      return existing !== undefined;
    }
    default:
      return false;
  }
}

async function deliverToAgent(
  agent: MessagingGroupAgent,
  agentGroup: AgentGroup,
  mg: MessagingGroup,
  event: InboundEvent,
  userId: string | null,
  adapterSupportsThreads: boolean,
  wake: boolean,
): Promise<void> {
  maybeAutoUnarchiveOnInbound(agentGroup);

  const { session, created } = resolveAgentSession(agent, mg, event, adapterSupportsThreads);

  const deliveryAddr = deliveryAddrFor(event);

  const agentMessageId = messageIdForAgent(event.message.id, agent.agent_group_id);
  await writeCanonicalSessionMessage({
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    messageId: agentMessageId,
    event,
    userId,
    deliveryAddr,
    trigger: wake ? 1 : 0,
  });

  log.info('Message routed', {
    sessionId: session.id,
    agentGroup: agent.agent_group_id,
    engage_mode: agent.engage_mode,
    kind: event.message.kind,
    userId,
    wake,
    created,
    agentGroupName: agentGroup.name,
  });

  if (wake) {
    await wakeWithTrace(
      session,
      event,
      {
        messageId: agentMessageId,
        turnText: () => textFromContent(safeParseContent(event.message.content)),
      },
      'deliverToAgent',
    );
  }
}

async function deliverToLogicalChannel(
  logicalChannel: LogicalChannel,
  agentGroup: AgentGroup,
  mg: MessagingGroup,
  event: InboundEvent,
  userId: string | null,
  adapter?: ChannelAdapter,
): Promise<void> {
  maybeAutoUnarchiveOnInbound(agentGroup);
  const { session, created } = resolveLogicalChannelSession(agentGroup.id, logicalChannel.id, mg.id, event.threadId);

  const deliveryAddr = deliveryAddrFor(event);

  const logicalChannelMessageId = messageIdForAgent(event.message.id, agentGroup.id);
  await writeCanonicalSessionMessage({
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    messageId: logicalChannelMessageId,
    event,
    userId,
    deliveryAddr,
    trigger: 1,
  });

  log.info('Message routed via logical channel', {
    sessionId: session.id,
    logicalChannelId: logicalChannel.id,
    agentGroup: agentGroup.id,
    kind: event.message.kind,
    userId,
    created,
    agentGroupName: agentGroup.name,
  });

  if (adapter?.supportsThreads && adapter.subscribe && event.threadId !== null && mg.is_group !== 0) {
    void adapter.subscribe(event.platformId, event.threadId).catch((err) => {
      log.warn('adapter.subscribe failed for logical channel', {
        channelType: event.channelType,
        threadId: event.threadId,
        logicalChannelId: logicalChannel.id,
        err,
      });
      recordRuntimeEvent({
        severity: 'error',
        summary: 'Adapter subscribe failed (logical-channel)',
        agentGroupId: agentGroup.id,
        detail: {
          kind: 'routing.adapter-failed',
          channelType: event.channelType,
          threadId: event.threadId ?? undefined,
          op: 'subscribe',
          error: err instanceof Error ? err.message : String(err),
        },
      });
    });
  }

  await wakeWithTrace(
    session,
    event,
    {
      messageId: logicalChannelMessageId,
      turnText: () => textFromContent(safeParseContent(event.message.content)),
    },
    'deliverToLogicalChannel',
  );
}

function messageIdForAgent(baseId: string | undefined, agentGroupId: string): string {
  const id = baseId && baseId.length > 0 ? baseId : generateId();
  return `${id}:${agentGroupId}`;
}
