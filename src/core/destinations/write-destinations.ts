import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getMessagingGroup } from '../../shared/db/messaging-groups.js';
import type { SessionDestination } from '../../shared/contracts/host-capabilities.js';
import { log } from '../../shared/log.js';
import type { Session } from '../../shared/types.js';
import { replaceSessionDestinations } from '../session/session-manager.js';
import { destinationsForSession } from './session-destinations.js';

export function writeDestinations(
  session: Pick<Session, 'id' | 'agent_group_id' | 'messaging_group_id'>,
  replace: (
    agentGroupId: string,
    sessionId: string,
    destinations: readonly SessionDestination[],
  ) => boolean = replaceSessionDestinations,
): void {
  const rows = destinationsForSession(session);
  const resolved: SessionDestination[] = [];

  for (const row of rows) {
    if (row.target_type === 'channel') {
      const mg = getMessagingGroup(row.target_id);
      if (!mg) continue;
      resolved.push({
        name: row.local_name,
        display_name: mg.name ?? row.local_name,
        type: 'channel',
        channel_type: mg.channel_type,
        platform_id: mg.platform_id,
        agent_group_id: null,
      });
    } else if (row.target_type === 'agent') {
      const ag = getAgentGroup(row.target_id);
      if (!ag) continue;
      resolved.push({
        name: row.local_name,
        display_name: ag.name,
        type: 'agent',
        channel_type: null,
        platform_id: null,
        agent_group_id: ag.id,
      });
    }
  }

  if (!replace(session.agent_group_id, session.id, resolved)) return;
  log.debug('Destination map written', { sessionId: session.id, count: resolved.length });
}
