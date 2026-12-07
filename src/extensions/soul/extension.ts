import path from 'node:path';

import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { getPrivateChatBinding } from '../../shared/db/logical-channels.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { findSessionForLogicalChannel } from '../../shared/db/sessions.js';
import { entryReadGroupsFrom } from '../../shared/entry-reads.js';
import { selectMaxEmailId } from '../email/queries.js';
import { getFeedDb } from '../feeds/db.js';
import { soulDeliveryPolicy } from './delivery-policy.js';
import { SOUL_EVENT_KINDS } from './event-kinds.js';
import { SOUL_AGENT_GROUP_ID, soulEntranceFragment } from './instruction-fragment.js';
import { soulProactiveFragment } from './proactive-fragment.js';
import {
  createSoulWake,
  localStamp,
  mailWakeSwitchOn,
  SOUL_MAIL_WAKE_SETTING,
  type SoulConversation,
} from './soul-wake.js';
import {
  firingIssues,
  fragmentsAfter,
  handedReviewsAfter,
  isSoulThread,
  listNmemThreads,
  maxFragmentId,
  maxHandedReviewEventId,
  waitingForUser,
  wakeJudgement,
} from './wake-readers.js';
import {
  chronicleFragmentSource,
  hermesReviewSource,
  lastingIssueSource,
  mailSource,
  nmemThreadSource,
  waitingSource,
  type WakeSource,
} from './wake-sources.js';

export const SOUL_LOGICAL_CHANNEL_ID = 'soul';

function soulConversation(): SoulConversation {
  const session = findSessionForLogicalChannel(SOUL_AGENT_GROUP_ID, SOUL_LOGICAL_CHANNEL_ID);
  const chat = getPrivateChatBinding(SOUL_LOGICAL_CHANNEL_ID, SOUL_AGENT_GROUP_ID);
  return {
    sessionId: session?.id ?? null,
    logicalChannelId: SOUL_LOGICAL_CHANNEL_ID,
    privateChat: chat
      ? {
          route: {
            platformId: chat.binding.platform_id,
            channelType: chat.binding.channel_type,
            threadId: chat.binding.thread_id,
          },
          messagingGroupId: chat.messagingGroupId,
        }
      : null,
  };
}

export const soulHostExtension = defineHostExtension({
  id: 'soul',
  capabilities: ['agent', 'sessions', 'state'],
  setup(api) {
    const wakesOn = () => mailWakeSwitchOn(api.settings.get(SOUL_MAIL_WAKE_SETTING));
    const entryReadGroups = entryReadGroupsFrom(api.settings);
    const timezone = () => api.install.timezone;
    api.contributeInstructionFragment(soulEntranceFragment);
    api.contributeInstructionFragment(soulProactiveFragment(wakesOn));
    api.addDeliveryPolicy(soulDeliveryPolicy);
    api.registerEventKinds(SOUL_EVENT_KINDS);
    const always: WakeSource[] = [
      nmemThreadSource({
        listThreads: () => listNmemThreads(() => api.settings.processEnv()),
        isOwnThread: isSoulThread,
      }),
      lastingIssueSource({ firing: firingIssues, stamp: (iso) => localStamp(timezone())(iso) }),
      waitingSource({ waiting: waitingForUser, stamp: (iso) => localStamp(timezone())(iso) }),
      hermesReviewSource({ maxEventId: maxHandedReviewEventId, handedAfter: handedReviewsAfter }),
    ];
    const readable: WakeSource[] = [
      mailSource({ feedDb: getFeedDb, maxEmailId: selectMaxEmailId, stamp: (iso) => localStamp(timezone())(iso) }),
      chronicleFragmentSource({ maxFragmentId, fragmentsAfter }),
    ];
    const stateDir = () => api.state.dir(SOUL_AGENT_GROUP_ID, '_mail-checks');
    const soulWake = createSoulWake({
      enabled: wakesOn,
      timezone,
      sources: () => (entryReadGroups().has(SOUL_AGENT_GROUP_ID) ? [...readable, ...always] : always),
      conversation: soulConversation,
      agent: api.agent,
      sessions: api.sessions,
      query: api.sessions.query,
      judgement: wakeJudgement,
      stateFile: () => path.join(stateDir(), 'soul-wakes.json'),
      mailChecksFile: () => path.join(stateDir(), 'mail-checks.json'),
      recordEvent: recordRuntimeEvent,
    });
    api.registerSweepJob({
      name: 'soul-wakes',
      failureLabel: 'Soul wake tick failed',
      run: ({ now }) => soulWake.tick(now),
    });
  },
});
