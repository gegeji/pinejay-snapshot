import { randomUUID } from 'node:crypto';

import type { McpServerConfig } from '../../core/container/container-config.js';
import { buildAgentGroupImage } from '../../core/container/container-runner.js';
import { respawnSessionContainer } from '../../core/container/container-restart.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getCurrentGroupConfigRevisionId } from '../../shared/groups-host/config-revisions.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { saveGroupConfig, type GroupConfigPatch } from '../../shared/groups-host/group-config-save.js';
import { recordAuditEvent } from '../../shared/db/audit-events.js';
import { log } from '../../shared/log.js';
import { writeSystemChat } from '../../shared/host-ops/system-chat.js';
import type { AuditStatus } from '../../shared/types.js';
import type { ApprovalHandler, ApprovalHandlerSession } from '../../shared/contracts/approval-handler.js';

function approvalOperationId(payload: Record<string, unknown>): string | null {
  return typeof payload.approval_id === 'string' ? payload.approval_id : null;
}

function recordSelfModApplyAudit(input: {
  session: ApprovalHandlerSession;
  payload: Record<string, unknown>;
  userId: string;
  action: 'apply_install_packages' | 'rebuild_agent_image' | 'apply_add_mcp_server' | 'restart_agent_container';
  status: AuditStatus;
  targetKind?: string;
  targetId?: string | null;
  summary: string;
  metadata?: Record<string, unknown>;
}): void {
  const operationId = approvalOperationId(input.payload);
  recordAuditEvent({
    actorKind: input.userId ? 'user' : 'system',
    actorId: input.userId || 'approval-handler',
    action: input.action,
    status: input.status,
    targetKind: input.targetKind ?? 'config',
    targetId: input.targetId ?? input.session.agent_group_id,
    operationId,
    causationId: operationId,
    sessionId: input.session.id,
    agentGroupId: input.session.agent_group_id,
    messagingGroupId: input.session.messaging_group_id,
    userId: input.userId || null,
    summary: input.summary,
    metadata: input.metadata,
  });
}

function killAndAuditRestart(input: {
  session: ApprovalHandlerSession;
  payload: Record<string, unknown>;
  userId: string;
  reason: string;
  metadata: Record<string, unknown>;
}): void {
  const { session, payload, userId, reason, metadata } = input;
  try {
    respawnSessionContainer(session.id, reason);
  } catch (e) {
    recordSelfModApplyAudit({
      session,
      payload,
      userId,
      action: 'restart_agent_container',
      status: 'failed',
      targetKind: 'container',
      targetId: session.id,
      summary: `Container restart signal failed: ${e instanceof Error ? e.message : String(e)}`,
      metadata,
    });
    throw e;
  }
  recordSelfModApplyAudit({
    session,
    payload,
    userId,
    action: 'restart_agent_container',
    status: 'succeeded',
    targetKind: 'container',
    targetId: session.id,
    summary: 'Container killed; fresh container will wake via onExit callback.',
    metadata,
  });
}

function packageMetadata(payload: Record<string, unknown>): Record<string, unknown> {
  const apt = Array.isArray(payload.apt) ? payload.apt.filter((item): item is string => typeof item === 'string') : [];
  const npm = Array.isArray(payload.npm) ? payload.npm.filter((item): item is string => typeof item === 'string') : [];
  return { apt, npm, aptCount: apt.length, npmCount: npm.length };
}

function dedupAppend(current: readonly string[], incoming: string[]): string[] {
  const existing = [...current];
  for (const pkg of incoming) {
    if (!existing.includes(pkg)) existing.push(pkg);
  }
  return existing;
}

function saveSelfModConfig(agentGroupId: string, action: string, patch: GroupConfigPatch): void {
  saveGroupConfig({
    agentGroupId,
    patch,
    actor: 'self-mod',
    source: 'self-mod',
    reason: `approved ${action}`,
    operationId: `self-mod:${action}:${randomUUID()}`,
    expectedRevisionId: getCurrentGroupConfigRevisionId(agentGroupId),
  });
}

function mcpServerMetadata(payload: Record<string, unknown>, restart?: string): Record<string, unknown> {
  const env =
    payload.env && typeof payload.env === 'object' && !Array.isArray(payload.env)
      ? (payload.env as Record<string, unknown>)
      : {};
  return {
    serverName: payload.name,
    command: payload.command,
    argsCount: Array.isArray(payload.args) ? payload.args.length : 0,
    envKeys: Object.keys(env),
    ...(restart ? { restart } : {}),
  };
}

export const applyInstallPackages: ApprovalHandler = async ({ session, payload, userId, notify }) => {
  const agentGroup = getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    recordSelfModApplyAudit({
      session,
      payload,
      userId,
      action: 'apply_install_packages',
      status: 'failed',
      targetId: session.agent_group_id,
      summary: 'agent group not found',
    });
    notify('install_packages approved but agent group missing.');
    return;
  }
  recordSelfModApplyAudit({
    session,
    payload,
    userId,
    action: 'apply_install_packages',
    status: 'requested',
    targetId: agentGroup.id,
    summary: 'Package install config update requested.',
    metadata: packageMetadata(payload),
  });

  const config = getGroupConfig(agentGroup.id);
  if (!config) {
    notify('install_packages approved but container config missing.');
    return;
  }

  try {
    saveSelfModConfig(agentGroup.id, 'install_packages', {
      ...(payload.apt ? { packagesApt: dedupAppend(config.packages.apt, payload.apt as string[]) } : {}),
      ...(payload.npm ? { packagesNpm: dedupAppend(config.packages.npm, payload.npm as string[]) } : {}),
    });
  } catch (err) {
    recordSelfModApplyAudit({
      session,
      payload,
      userId,
      action: 'apply_install_packages',
      status: 'failed',
      targetId: agentGroup.id,
      summary: `Package install config update failed: ${err instanceof Error ? err.message : String(err)}`,
      metadata: packageMetadata(payload),
    });
    throw err;
  }
  recordSelfModApplyAudit({
    session,
    payload,
    userId,
    action: 'apply_install_packages',
    status: 'succeeded',
    targetId: agentGroup.id,
    summary: 'Package install config updated.',
    metadata: packageMetadata(payload),
  });

  const pkgs = [
    ...((payload.apt as string[] | undefined) || []),
    ...((payload.npm as string[] | undefined) || []),
  ].join(', ');
  log.info('Package install approved', { agentGroupId: session.agent_group_id, userId });
  try {
    await buildAgentGroupImage(session.agent_group_id);
  } catch (e) {
    recordSelfModApplyAudit({
      session,
      payload,
      userId,
      action: 'rebuild_agent_image',
      status: 'failed',
      targetId: agentGroup.id,
      summary: `Agent image rebuild failed: ${e instanceof Error ? e.message : String(e)}`,
      metadata: packageMetadata(payload),
    });
    notify(
      `Packages added to config (${pkgs}) but rebuild failed: ${e instanceof Error ? e.message : String(e)}. Tell the user — an admin will need to retry the install_packages request or inspect the build logs.`,
    );
    log.error('Bundled rebuild failed after install approval', { agentGroupId: session.agent_group_id, err: e });
    return;
  }
  recordSelfModApplyAudit({
    session,
    payload,
    userId,
    action: 'rebuild_agent_image',
    status: 'succeeded',
    targetId: agentGroup.id,
    summary: 'Agent image rebuilt after package install config update.',
    metadata: packageMetadata(payload),
  });

  writeSystemChat(
    session,
    `Packages installed (${pkgs}) and container rebuilt. Verify the new packages are available (e.g. run them or check versions) and report the result to the user.`,
    { idPrefix: 'appr-note', wake: false, onWake: 1 },
  );
  killAndAuditRestart({ session, payload, userId, reason: 'rebuild applied', metadata: packageMetadata(payload) });
  log.info('Container rebuild completed (bundled with install)', { agentGroupId: session.agent_group_id });
};

export const applyAddMcpServer: ApprovalHandler = async ({ session, payload, userId, notify }) => {
  const agentGroup = getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    recordSelfModApplyAudit({
      session,
      payload,
      userId,
      action: 'apply_add_mcp_server',
      status: 'failed',
      targetId: session.agent_group_id,
      summary: 'agent group not found',
    });
    notify('add_mcp_server approved but agent group missing.');
    return;
  }
  recordSelfModApplyAudit({
    session,
    payload,
    userId,
    action: 'apply_add_mcp_server',
    status: 'requested',
    targetId: agentGroup.id,
    summary: 'MCP server config update requested.',
    metadata: mcpServerMetadata(payload),
  });
  const mcpConfig = getGroupConfig(agentGroup.id);
  if (!mcpConfig) {
    notify('add_mcp_server approved but container config missing.');
    return;
  }

  try {
    const servers: Record<string, McpServerConfig> = { ...mcpConfig.mcpServers };
    servers[payload.name as string] = {
      command: payload.command as string,
      args: (payload.args as string[]) || [],
      env: (payload.env as Record<string, string>) || {},
    };
    saveSelfModConfig(agentGroup.id, 'add_mcp_server', { mcpServers: servers });
  } catch (err) {
    recordSelfModApplyAudit({
      session,
      payload,
      userId,
      action: 'apply_add_mcp_server',
      status: 'failed',
      targetId: agentGroup.id,
      summary: `MCP server config update failed: ${err instanceof Error ? err.message : String(err)}`,
      metadata: mcpServerMetadata(payload),
    });
    throw err;
  }

  recordSelfModApplyAudit({
    session,
    payload,
    userId,
    action: 'apply_add_mcp_server',
    status: 'succeeded',
    targetId: agentGroup.id,
    summary: 'MCP server config updated; container will be restarted on next message.',
    metadata: mcpServerMetadata(payload, 'container_killed_for_next_message'),
  });
  writeSystemChat(
    session,
    `MCP server "${payload.name}" added. Verify it's available (e.g. list your tools) and report the result to the user.`,
    { idPrefix: 'appr-note', wake: false, onWake: 1 },
  );
  killAndAuditRestart({ session, payload, userId, reason: 'mcp server added', metadata: mcpServerMetadata(payload) });
  notify(`MCP server "${payload.name}" added. Your container will restart with it on the next message.`);
  log.info('MCP server add approved', { agentGroupId: session.agent_group_id, userId });
};
