import path from 'path';
import fs from 'fs';

import { getAgentGroup, getAgentGroupByFolder } from '../../shared/db/agent-groups.js';
import { getDb } from '../../shared/db/connection.js';
import { recordAuditEvent } from '../../shared/db/audit-events.js';
import { getSpawnPauseState, isSpawnPaused } from '../../shared/db/spawn-pause.js';
import type { DeliveryActionContext, DeliveryActionSession } from '../../shared/contracts/delivery-action.js';
import { provisionAgentGroup } from '../../shared/groups-host/group-provision.js';
import { log } from '../../shared/log.js';
import type { AgentGroup } from '../../shared/types.js';
import { getOwners, isGlobalAdmin, isOwner } from '../../core/permissions/db/user-roles.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { createDestination, getDestinationByName, normalizeName } from '../../core/destinations/agent-destinations.js';
import { agentToAgentHost } from './host-context.js';
import { writeDestinations } from '../../core/destinations/write-destinations.js';
import { notifyAgent } from '../../core/approvals/primitive.js';

function auditCreateAgent(
  session: DeliveryActionSession,
  status: 'requested' | 'succeeded' | 'failed' | 'rejected',
  summary: string,
  options: {
    operationId: string | null;
    causationId: string | null;
    targetKind?: string;
    targetId?: string | null;
    metadata?: Record<string, unknown>;
  },
): void {
  const metadata = options.metadata ?? {};

  recordAuditEvent({
    actorKind: 'agent',
    actorId: session.agent_group_id,
    action: 'create_agent',
    status,
    targetKind: options.targetKind ?? 'agent_group',
    targetId: options.targetId ?? null,
    operationId: options.operationId,
    causationId: options.causationId,
    sessionId: session.id,
    agentGroupId: session.agent_group_id,
    messagingGroupId: session.messaging_group_id,
    summary,
    metadata,
  });
}

function auditDestinationProjection(
  session: DeliveryActionSession,
  status: 'succeeded' | 'failed',
  summary: string,
  options: {
    operationId: string | null;
    causationId: string | null;
    targetId: string;
    metadata?: Record<string, unknown>;
  },
): void {
  recordAuditEvent({
    actorKind: 'agent',
    actorId: session.agent_group_id,
    action: 'project_agent_destinations',
    status,
    targetKind: 'agent_destination',
    targetId: options.targetId,
    operationId: options.operationId,
    causationId: options.causationId,
    sessionId: session.id,
    agentGroupId: session.agent_group_id,
    messagingGroupId: session.messaging_group_id,
    summary,
    metadata: options.metadata,
  });
}

function resolveInitiatorUserIdFromSession(session: DeliveryActionSession): string | null {
  const contents = agentToAgentHost.get().sessions.query.recentChatContents(session.agent_group_id, session.id, 20);
  for (const content of contents) {
    const userId = extractSenderUserId(content);
    if (userId) return userId;
  }

  const owners = getOwners();
  if (owners.length > 0) return owners[0].user_id;
  return null;
}

function extractSenderUserId(rawContent: string): string | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawContent) as Record<string, unknown>;
  } catch {
    return null;
  }
  const senderId = typeof parsed.senderId === 'string' ? parsed.senderId : undefined;
  const sender = typeof parsed.sender === 'string' ? parsed.sender : undefined;
  const author =
    typeof parsed.author === 'object' && parsed.author !== null
      ? (parsed.author as Record<string, unknown>)
      : undefined;
  const authorUserId = typeof author?.userId === 'string' ? (author.userId as string) : undefined;
  const senderObject =
    typeof parsed.sender === 'object' && parsed.sender !== null
      ? (parsed.sender as Record<string, unknown>)
      : undefined;
  const canonicalUserId =
    typeof senderObject?.user_id === 'string'
      ? (senderObject.user_id as string)
      : typeof senderObject?.userId === 'string'
        ? (senderObject.userId as string)
        : undefined;
  const candidate = canonicalUserId ?? senderId ?? sender ?? authorUserId;
  if (!candidate) return null;
  if (candidate === 'system') return null;
  return candidate.includes(':') ? candidate : null;
}

function dedupeName(base: string, exists: (candidate: string) => boolean): string {
  let candidate = base;
  let suffix = 2;
  while (exists(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix++;
  }
  return candidate;
}

export async function handleCreateAgent(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  context?: DeliveryActionContext,
): Promise<void> {
  const requestId = content.requestId as string;
  const name = content.name as string;
  const instructions = content.instructions as string | null;
  const operationId = context?.messageId ?? (typeof requestId === 'string' ? requestId : null);
  const causationId = context?.messageId ?? null;

  if (isSpawnPaused()) {
    const pause = getSpawnPauseState();
    auditCreateAgent(session, 'rejected', 'create_agent rejected: global spawn pause is active.', {
      operationId,
      causationId,
      targetKind: 'agent_group',
      metadata: { request_id: requestId, name, reason: 'spawn_paused', pause_reason: pause.reason },
    });
    notifyAgent(
      session,
      `create_agent denied — new agent creation is globally paused${pause.reason ? `: ${pause.reason}` : '.'}`,
    );
    log.warn('create_agent denied: global spawn pause active', {
      sessionId: session.id,
      agentGroupId: session.agent_group_id,
      name,
    });
    return;
  }

  const initiator = resolveInitiatorUserIdFromSession(session);
  if (!initiator) {
    log.warn('create_agent denied: cannot resolve initiator user', {
      sessionId: session.id,
      agentGroupId: session.agent_group_id,
      name,
    });
    notifyAgent(session, 'create_agent denied — cannot identify requesting user');
    return;
  }
  if (!(isOwner(initiator) || isGlobalAdmin(initiator))) {
    log.warn('create_agent denied: non-admin user attempted spawn', {
      sessionId: session.id,
      agentGroupId: session.agent_group_id,
      initiator,
      name,
    });
    notifyAgent(session, 'create_agent denied — requires global admin or owner role');
    return;
  }

  const sourceGroup = getAgentGroup(session.agent_group_id);
  if (!sourceGroup) {
    auditCreateAgent(session, 'rejected', `create_agent rejected: source agent group not found.`, {
      operationId,
      causationId,
      targetKind: 'agent_group',
      targetId: session.agent_group_id,
      metadata: {
        request_id: requestId,
        name,
        reason: 'missing_source_group',
      },
    });
    notifyAgent(session, `create_agent failed: source agent group not found.`);
    log.warn('create_agent failed: missing source group', { sessionAgentGroup: session.agent_group_id, name });
    return;
  }

  const localName = normalizeName(name);

  if (getDestinationByName(sourceGroup.id, localName)) {
    auditCreateAgent(
      session,
      'rejected',
      `Cannot create agent "${name}": already have a destination named "${localName}".`,
      {
        operationId,
        causationId,
        targetKind: 'agent_destination',
        targetId: `${sourceGroup.id}:${localName}`,
        metadata: {
          request_id: requestId,
          name,
          local_name: localName,
          reason: 'duplicate_destination',
        },
      },
    );
    notifyAgent(session, `Cannot create agent "${name}": you already have a destination named "${localName}".`);
    return;
  }

  const folder = dedupeName(localName, (candidate) => !!getAgentGroupByFolder(candidate));

  const groupsDir = agentToAgentHost.get().install.groupsDir;
  const groupPath = path.join(groupsDir, folder);
  const resolvedPath = path.resolve(groupPath);
  const resolvedGroupsDir = path.resolve(groupsDir);
  if (!resolvedPath.startsWith(resolvedGroupsDir + path.sep)) {
    auditCreateAgent(session, 'rejected', `Cannot create agent "${name}": invalid folder path.`, {
      operationId,
      causationId,
      targetKind: 'agent_group',
      metadata: {
        request_id: requestId,
        name,
        local_name: localName,
        folder,
        resolved_path: resolvedPath,
        reason: 'invalid_folder_path',
      },
    });
    notifyAgent(session, `Cannot create agent "${name}": invalid folder path.`);
    log.error('create_agent path traversal attempt', { folder, resolvedPath });
    return;
  }

  const agentGroupId = newId('ag');
  const now = new Date().toISOString();

  const newGroup: AgentGroup = {
    id: agentGroupId,
    name,
    folder,
    created_at: now,
  };

  auditCreateAgent(session, 'requested', `Agent "${localName}" creation requested.`, {
    operationId,
    causationId,
    targetKind: 'agent_group',
    targetId: agentGroupId,
    metadata: {
      request_id: requestId,
      name,
      created_agent_group_id: agentGroupId,
      local_name: localName,
      folder,
    },
  });

  const completedStages: string[] = [];
  let filesystemCreated = false;
  try {
    getDb().transaction(() => {
      provisionAgentGroup(newGroup, { instructions: instructions ?? undefined });
      completedStages.push('agent_group_row');
      filesystemCreated = true;
      completedStages.push('group_filesystem');

      createDestination({
        agent_group_id: sourceGroup.id,
        local_name: localName,
        target_type: 'agent',
        target_id: agentGroupId,
        created_at: now,
      });
      completedStages.push('parent_destination');
      const parentName = dedupeName('parent', (candidate) => !!getDestinationByName(agentGroupId, candidate));
      createDestination({
        agent_group_id: agentGroupId,
        local_name: parentName,
        target_type: 'agent',
        target_id: sourceGroup.id,
        created_at: now,
      });
      completedStages.push('child_destination');

      auditCreateAgent(session, 'succeeded', `Agent "${localName}" created.`, {
        operationId,
        causationId,
        targetKind: 'agent_group',
        targetId: agentGroupId,
        metadata: {
          request_id: requestId,
          name,
          created_agent_group_id: agentGroupId,
          local_name: localName,
          folder,
          completed_stages: [...completedStages],
        },
      });
    })();
  } catch (err) {
    if (filesystemCreated) {
      fs.rmSync(groupPath, { recursive: true, force: true });
    }
    auditCreateAgent(session, 'failed', `create_agent failed: ${err instanceof Error ? err.message : String(err)}`, {
      operationId,
      causationId,
      targetKind: 'agent_group',
      targetId: agentGroupId,
      metadata: {
        request_id: requestId,
        name,
        local_name: localName,
        folder,
        created_agent_group_id: agentGroupId,
        completed_stages: completedStages,
      },
    });
    throw err;
  }

  try {
    writeDestinations(session);
  } catch (err) {
    auditDestinationProjection(
      session,
      'failed',
      `Destination projection failed after creating agent "${localName}": ${err instanceof Error ? err.message : String(err)}`,
      {
        operationId,
        causationId,
        targetId: `${sourceGroup.id}:${localName}`,
        metadata: {
          request_id: requestId,
          name,
          local_name: localName,
          folder,
          created_agent_group_id: agentGroupId,
          completed_stages: completedStages,
        },
      },
    );
    log.error('create_agent destination projection failed after central commit', {
      agentGroupId,
      localName,
      parent: sourceGroup.id,
      err,
    });
  }

  notifyAgent(
    session,
    `Agent "${localName}" created. You can now message it with <message to="${localName}">...</message>.`,
  );
  log.info('Agent group created', { agentGroupId, name, localName, folder, parent: sourceGroup.id });
}
