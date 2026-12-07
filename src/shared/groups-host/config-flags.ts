import {
  getAgentGroupConfigFlags,
  updateAgentGroupConfigFlags,
  type AgentGroupConfigFlagUpdates,
} from '../db/agent-groups.js';
import { recordAuditEvent } from '../db/audit-events.js';
import { getDb } from '../db/connection.js';
import type { AuditActorKind } from '../types.js';

export interface AgentGroupConfigFlagChange {
  readonly actorKind: AuditActorKind;
  readonly actorId: string;
  readonly reason: string;
  readonly operationId?: string | null;
}

export function setAgentGroupConfigFlags(
  agentGroupId: string,
  updates: AgentGroupConfigFlagUpdates,
  change: AgentGroupConfigFlagChange,
): AgentGroupConfigFlagUpdates {
  const keys = (Object.keys(updates) as (keyof AgentGroupConfigFlagUpdates)[]).filter(
    (key) => updates[key] !== undefined,
  );
  const db = getDb();
  return db.transaction((): AgentGroupConfigFlagUpdates => {
    const current = getAgentGroupConfigFlags(agentGroupId, keys);
    if (!current || keys.length === 0) return {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const key of keys) {
      if (current[key] === updates[key]) continue;
      before[key] = current[key];
      after[key] = updates[key];
    }
    const changed = Object.keys(after);
    if (changed.length === 0) return {};
    updateAgentGroupConfigFlags(agentGroupId, after as AgentGroupConfigFlagUpdates);
    recordAuditEvent({
      actorKind: change.actorKind,
      actorId: change.actorId,
      action: 'agent_group.config_flags.update',
      status: 'succeeded',
      targetKind: 'agent_group',
      targetId: agentGroupId,
      agentGroupId,
      operationId: change.operationId ?? null,
      summary: `group ${agentGroupId} flags: ${changed.join(', ')}`,
      metadata: { reason: change.reason, before, after },
    });
    return after as AgentGroupConfigFlagUpdates;
  })();
}
