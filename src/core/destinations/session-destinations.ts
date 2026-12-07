import { getDb, hasTable } from '../../shared/db/connection.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import type { DestinationScope } from '../../shared/groups-host/group-config-contract.js';
import type { AgentDestination, Session } from '../../shared/types.js';
import { getDestinations, hasDestination } from './agent-destinations.js';

export type DestinationSession = Pick<Session, 'agent_group_id' | 'messaging_group_id'>;

export type SendTarget = { type: 'channel'; messagingGroupId: string } | { type: 'agent'; agentGroupId: string };

function destinationScope(agentGroupId: string): DestinationScope {
  return getGroupConfig(agentGroupId)?.destinationScope ?? 'group';
}

function isOriginChat(session: DestinationSession, target: SendTarget): boolean {
  return target.type === 'channel' && target.messagingGroupId === session.messaging_group_id;
}

export function destinationsForSession(session: DestinationSession): AgentDestination[] {
  const rows = getDestinations(session.agent_group_id);
  if (destinationScope(session.agent_group_id) === 'group') return rows;
  return rows.filter((row) => row.target_type === 'channel' && row.target_id === session.messaging_group_id);
}

export function sessionMaySendTo(session: DestinationSession, target: SendTarget): boolean {
  if (isOriginChat(session, target)) return true;
  if (destinationScope(session.agent_group_id) === 'origin') return false;
  if (target.type === 'agent') {
    return (
      target.agentGroupId === session.agent_group_id ||
      hasDestination(session.agent_group_id, 'agent', target.agentGroupId)
    );
  }
  if (!hasTable(getDb(), 'agent_destinations')) return true;
  return hasDestination(session.agent_group_id, 'channel', target.messagingGroupId);
}
