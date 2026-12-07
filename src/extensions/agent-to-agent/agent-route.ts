import { createHash } from 'node:crypto';
import fs from 'fs';
import path from 'path';

import { isSafeAttachmentName } from '../../core/inbound/attachment-safety.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import type { HostAgentCapabilities, HostSessionQueries } from '../../shared/contracts/host-capabilities.js';
import { getSession } from '../../shared/db/sessions.js';
import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import { ensureContainedInboxDir, isPathInside } from '../../core/inbound/inbox-safety.js';
import { log } from '../../shared/log.js';
import { resolveSession, sessionDir } from '../../core/session/session-manager.js';
import type { Session } from '../../shared/types.js';
import { sessionMaySendTo } from '../../core/destinations/session-destinations.js';

export { isSafeAttachmentName };

export interface ForwardedAttachment {
  name: string;
  filename: string;
  type: 'file';
  localPath: string;
}

export function forwardAttachedFiles(
  source: { agentGroupId: string; sessionId: string; messageId: string; filenames: string[] },
  target: { agentGroupId: string; sessionId: string; messageId: string },
): ForwardedAttachment[] {
  if (source.filenames.length === 0) return [];

  if (!isSafeAttachmentName(source.messageId)) {
    log.warn('agent-route: rejecting unsafe source outbox message id', { sourceMsgId: source.messageId });
    return [];
  }

  const sourceDir = path.join(sessionDir(source.agentGroupId, source.sessionId), 'outbox', source.messageId);
  if (!fs.existsSync(sourceDir)) {
    log.warn('agent-route: source outbox dir missing, no files forwarded', {
      sourceMsgId: source.messageId,
      sourceDir,
    });
    return [];
  }

  let realSourceDir: string;
  try {
    const sourceDirStat = fs.lstatSync(sourceDir);
    if (!sourceDirStat.isDirectory() || sourceDirStat.isSymbolicLink()) {
      log.warn('agent-route: rejecting unsafe source outbox dir', { sourceMsgId: source.messageId, sourceDir });
      return [];
    }
    realSourceDir = fs.realpathSync(sourceDir);
  } catch (err) {
    log.warn('agent-route: failed to inspect source outbox dir', { sourceMsgId: source.messageId, sourceDir, err });
    return [];
  }

  const inboxRoot = path.join(sessionDir(target.agentGroupId, target.sessionId), 'inbox');
  const targetInboxDir = ensureContainedInboxDir(inboxRoot, target.messageId, {
    targetGroup: target.agentGroupId,
    targetSession: target.sessionId,
    targetMsgId: target.messageId,
  });
  if (!targetInboxDir) {
    return [];
  }

  const attachments: ForwardedAttachment[] = [];
  for (const filename of source.filenames) {
    if (!isSafeAttachmentName(filename)) {
      log.warn('agent-route: rejecting unsafe attachment filename (path traversal attempt?)', {
        sourceMsgId: source.messageId,
        filename,
      });
      continue;
    }
    const src = path.join(sourceDir, filename);
    let realSrc: string;
    try {
      const srcStat = fs.lstatSync(src);
      if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
        log.warn('agent-route: rejecting unsafe source outbox file', { sourceMsgId: source.messageId, filename });
        continue;
      }
      realSrc = fs.realpathSync(src);
    } catch {
      log.warn('agent-route: referenced file missing in source outbox, skipped', {
        sourceMsgId: source.messageId,
        filename,
      });
      continue;
    }
    if (!isPathInside(realSourceDir, realSrc)) {
      log.warn('agent-route: rejecting source file outside source outbox dir', {
        sourceMsgId: source.messageId,
        filename,
      });
      continue;
    }
    const dst = path.join(targetInboxDir, filename);
    try {
      fs.copyFileSync(realSrc, dst, fs.constants.COPYFILE_EXCL);
    } catch (err) {
      log.warn('agent-route: refusing to write target inbox file', {
        sourceMsgId: source.messageId,
        targetMsgId: target.messageId,
        filename,
        err,
      });
      continue;
    }
    attachments.push({
      name: filename,
      filename,
      type: 'file',
      localPath: `inbox/${target.messageId}/${filename}`,
    });
  }
  return attachments;
}

export interface AgentRouteCapabilities {
  readonly notify: HostAgentCapabilities['notify'];
  readonly peerOriginSession: HostSessionQueries['peerOriginSession'];
}

export type RouteSourceSession = Pick<Session, 'id' | 'agent_group_id' | 'messaging_group_id'>;

export interface RoutableAgentMessage {
  id: string;
  platform_id: string | null;
  content: string;
  in_reply_to?: string | null;
}

function resolveTargetSession(
  msg: RoutableAgentMessage,
  sourceSession: RouteSourceSession,
  targetAgentGroupId: string,
  capabilities: AgentRouteCapabilities,
): Session {
  const originSessionId = capabilities.peerOriginSession(
    sourceSession.agent_group_id,
    sourceSession.id,
    msg.in_reply_to ?? null,
    targetAgentGroupId,
  );
  if (originSessionId) {
    const candidate = getSession(originSessionId);
    if (candidate && candidate.agent_group_id === targetAgentGroupId && candidate.status === 'active') {
      return candidate;
    }
  }
  return resolveSession(targetAgentGroupId, null, null, 'agent-shared').session;
}

export async function routeAgentMessage(
  msg: RoutableAgentMessage,
  session: RouteSourceSession,
  capabilities: AgentRouteCapabilities,
): Promise<void> {
  const targetAgentGroupId = msg.platform_id;
  if (!targetAgentGroupId) {
    throw new Error(`agent-to-agent message ${msg.id} is missing a target agent group id`);
  }
  if (!sessionMaySendTo(session, { type: 'agent', agentGroupId: targetAgentGroupId })) {
    throw new PermanentDeliveryError(
      `unauthorized agent-to-agent: ${session.agent_group_id} has no destination for ${targetAgentGroupId}`,
      {
        reason: 'unauthorized-agent-destination',
        throwSite: 'src/extensions/agent-to-agent/agent-route.ts:routeAgentMessage',
        errorClass: 'AuthorizationError',
      },
    );
  }
  if (!getAgentGroup(targetAgentGroupId)) {
    throw new Error(`target agent group ${targetAgentGroupId} not found for message ${msg.id}`);
  }
  const targetSession = resolveTargetSession(msg, session, targetAgentGroupId, capabilities);
  const a2aMsgId = `a2a-${createHash('sha256').update(`${session.id}\n${msg.id}`).digest('hex').slice(0, 32)}`;

  const forwardedContent = forwardFileAttachments(msg, a2aMsgId, session, targetAgentGroupId, targetSession.id);

  await capabilities.notify(targetAgentGroupId, targetSession.id, {
    id: a2aMsgId,
    kind: 'chat',
    content: forwardedContent,
    route: { platformId: session.agent_group_id, channelType: 'agent', threadId: null },
    sourceSessionId: session.id,
  });
  log.info('Agent message routed', {
    from: session.agent_group_id,
    to: targetAgentGroupId,
    targetSession: targetSession.id,
    a2aMsgId,
    forwardedFileCount: countForwardedFiles(forwardedContent),
  });
}

function forwardFileAttachments(
  msg: RoutableAgentMessage,
  a2aMsgId: string,
  sourceSession: RouteSourceSession,
  targetAgentGroupId: string,
  targetSessionId: string,
): string {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(msg.content);
  } catch {
    return msg.content;
  }
  const files = parsed.files as unknown;
  if (!Array.isArray(files) || files.length === 0) return msg.content;
  const filenames = files.filter((f): f is string => typeof f === 'string');
  if (filenames.length === 0) return msg.content;

  const attachments = forwardAttachedFiles(
    {
      agentGroupId: sourceSession.agent_group_id,
      sessionId: sourceSession.id,
      messageId: msg.id,
      filenames,
    },
    {
      agentGroupId: targetAgentGroupId,
      sessionId: targetSessionId,
      messageId: a2aMsgId,
    },
  );

  const existing = Array.isArray(parsed.attachments) ? (parsed.attachments as Record<string, unknown>[]) : [];
  parsed.attachments = [...existing, ...attachments];

  return JSON.stringify(parsed);
}

function countForwardedFiles(contentStr: string): number {
  try {
    const parsed = JSON.parse(contentStr);
    return Array.isArray(parsed.attachments) ? parsed.attachments.length : 0;
  } catch {
    return 0;
  }
}
