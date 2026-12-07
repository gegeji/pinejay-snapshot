import { createAgentGroup, getAgentGroup, setAgentGroupArchived } from '../../../shared/db/agent-groups.js';
import {
  createMessagingGroup,
  createMessagingGroupAgent,
  getMessagingGroupAgentByPair,
  getMessagingGroupByPlatform,
  setMessagingGroupDisabledAt,
} from '../../../shared/db/messaging-groups.js';
import type { HostAgentCapabilities } from '../../../shared/contracts/host-capabilities.js';
import { log } from '../../../shared/log.js';
import { newId } from '../../../shared/contracts/shared/ids.js';

export const CHRONICLE_WEB_AGENT_ID = 'chronicle_web_agent';
export const CHRONICLE_WEB_PLATFORM_ID = 'chronicle-panel';
export const CHECK_ASSISTANT_PLATFORM_ID = 'chronicle-check';
const CHRONICLE_WEB_FOLDER = 'chronicle_web_agent';

export function bootstrapChronicleWeb(agent: Pick<HostAgentCapabilities, 'initGroupFolder'>): void {
  const now = new Date().toISOString();

  const agRow = {
    id: CHRONICLE_WEB_AGENT_ID,
    name: 'Chronicle 修史顾问',
    folder: CHRONICLE_WEB_FOLDER,
    created_at: now,
  };

  const ag = getAgentGroup(CHRONICLE_WEB_AGENT_ID);
  if (!ag) {
    createAgentGroup(agRow);
    log.info('chronicle-web: created agent group', { id: CHRONICLE_WEB_AGENT_ID });
  }
  agent.initGroupFolder(ag ?? agRow);

  const mgId = newId('mg');
  const mgRow = {
    id: mgId,
    channel_type: 'web',
    platform_id: CHRONICLE_WEB_PLATFORM_ID,
    name: 'Chronicle 面板' as string | null,
    is_group: 0,
    unknown_sender_policy: 'public' as const,
    created_at: now,
  };

  const mg = getMessagingGroupByPlatform('web', CHRONICLE_WEB_PLATFORM_ID);
  if (!mg) {
    createMessagingGroup(mgRow);
    log.info('chronicle-web: created messaging group', { platformId: CHRONICLE_WEB_PLATFORM_ID });
  }

  if (mg?.disabled_at) {
    setMessagingGroupDisabledAt(mg.id, null);
    if (getAgentGroup(CHRONICLE_WEB_AGENT_ID)?.archived_at) setAgentGroupArchived(CHRONICLE_WEB_AGENT_ID, null);
    log.info('chronicle-web: restored after being disabled', { mg: mg.id, ag: CHRONICLE_WEB_AGENT_ID });
  }

  const effectiveMg = mg ?? mgRow;
  if (!getMessagingGroupAgentByPair(effectiveMg.id, CHRONICLE_WEB_AGENT_ID)) {
    createMessagingGroupAgent({
      id: newId('mga'),
      messaging_group_id: effectiveMg.id,
      agent_group_id: CHRONICLE_WEB_AGENT_ID,
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'per-thread',
      priority: 0,
      created_at: now,
    });
    log.info('chronicle-web: wired messaging group → agent', { mg: effectiveMg.id, ag: CHRONICLE_WEB_AGENT_ID });
  }
}

export function markChronicleWebDisabled(): void {
  const mg = getMessagingGroupByPlatform('web', CHRONICLE_WEB_PLATFORM_ID);
  if (!mg) return;
  const now = new Date().toISOString();
  if (!mg.disabled_at) setMessagingGroupDisabledAt(mg.id, now);
  const group = getAgentGroup(CHRONICLE_WEB_AGENT_ID);
  if (group && group.archived_at == null) setAgentGroupArchived(CHRONICLE_WEB_AGENT_ID, now);
  log.info('chronicle-web: marked disabled', { mg: mg.id, ag: CHRONICLE_WEB_AGENT_ID });
  const check = getMessagingGroupByPlatform('web', CHECK_ASSISTANT_PLATFORM_ID);
  if (check && !check.disabled_at) setMessagingGroupDisabledAt(check.id, now);
}
