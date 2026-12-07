import { createAgentGroup, getAgentGroup } from '../src/shared/db/agent-groups.js';
import {
  createMessagingGroup,
  createMessagingGroupAgent,
  getMessagingGroup,
} from '../src/shared/db/messaging-groups.js';
import { openCentralDb } from './lib/central-db.js';

const AGENT_GROUP_ID = 'ag-main';
const MESSAGING_GROUP_ID = 'mg-discord';
const CHANNEL_ID = process.env.DISCORD_SEED_CHANNEL_ID;
if (!CHANNEL_ID || !/^discord:\d+:\d+$/.test(CHANNEL_ID)) {
  throw new Error('Set DISCORD_SEED_CHANNEL_ID to discord:<guild-id>:<channel-id> before seeding.');
}

openCentralDb();

if (!getAgentGroup(AGENT_GROUP_ID)) {
  createAgentGroup({
    id: AGENT_GROUP_ID,
    name: 'Main',
    folder: 'main',
    created_at: new Date().toISOString(),
  });
  console.log('Created agent group:', AGENT_GROUP_ID);
} else {
  console.log('Agent group already exists:', AGENT_GROUP_ID);
}

if (!getMessagingGroup(MESSAGING_GROUP_ID)) {
  createMessagingGroup({
    id: MESSAGING_GROUP_ID,
    channel_type: 'discord',
    platform_id: CHANNEL_ID,
    name: 'Discord Test',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: new Date().toISOString(),
  });
  console.log('Created messaging group:', MESSAGING_GROUP_ID);
} else {
  console.log('Messaging group already exists:', MESSAGING_GROUP_ID);
}

try {
  createMessagingGroupAgent({
    id: 'mga-discord',
    messaging_group_id: MESSAGING_GROUP_ID,
    agent_group_id: AGENT_GROUP_ID,
    engage_mode: 'mention-sticky',
    engage_pattern: null,
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 0,
    created_at: new Date().toISOString(),
  });
  console.log('Created messaging_group_agent link');
} catch (err: any) {
  if (err.message?.includes('UNIQUE')) {
    console.log('Messaging group agent link already exists');
  } else {
    throw err;
  }
}

console.log('Done! From your configured codeRoot run: pnpm workflow deploy');
