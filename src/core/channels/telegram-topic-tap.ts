import { getAgentGroup, updateAgentGroup } from '../../shared/db/agent-groups.js';
import { getLogicalChannelForBinding, upsertLogicalChannel } from '../../shared/db/logical-channels.js';
import { upsertTopicTitle } from '../../shared/db/telegram-topic-titles.js';
import { log } from '../../shared/log.js';

export function applyTopicTitleToExistingChannel(
  channelType: string,
  platformId: string,
  threadId: string,
  title: string,
): void {
  const match = getLogicalChannelForBinding(channelType, platformId, threadId);
  if (!match || match.channel.name === title) return;
  const oldName = match.channel.name;
  upsertLogicalChannel({ ...match.channel, name: title });
  const ag = getAgentGroup(match.channel.agent_group_id);
  if (ag && ag.name === oldName) updateAgentGroup(ag.id, { name: title });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function captureForumTopicTitle(update: any): void {
  const msg = update?.message ?? update?.edited_message;
  if (!msg) return;
  const rawName = msg.forum_topic_created?.name ?? msg.forum_topic_edited?.name;
  if (typeof rawName !== 'string' || !rawName.trim()) return;
  const chatId = msg.chat?.id;
  // On the create service message message_id IS the topic root id; edits carry
  // message_thread_id. Prefer the thread id, fall back to message_id.
  const topicId = msg.message_thread_id ?? msg.message_id;
  if (chatId == null || topicId == null) return;

  const threadId = `telegram:${chatId}:${topicId}`;
  const title = rawName.trim();
  upsertTopicTitle(threadId, title);
  applyTopicTitleToExistingChannel('telegram', `telegram:${chatId}`, threadId, title);
  log.info('Captured Telegram topic title', { threadId, title });
}

export function installForumTopicTap(adapter: unknown, waitForHostReady?: () => Promise<boolean>): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const a = adapter as any;
  const orig = typeof a?.processUpdate === 'function' ? a.processUpdate.bind(a) : null;
  if (!orig) {
    log.warn('Telegram forum-topic tap not installed: processUpdate not found');
    return;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  a.processUpdate = (rawUpdate: any, options?: any) => {
    // The adapter's polling loop passes this return value straight to
    // Promise.allSettled, so it must stay the adapter's synchronous task
    // array. Returning a Promise made every polled update throw "object is
    // not iterable": the update was processed, recorded as failed and
    // redelivered forever. The webhook path ignores the return value, which is
    // why this only showed on the polling deployment.
    const tasks = orig(rawUpdate, options);
    const titleWork = Promise.resolve()
      .then(() => waitForHostReady?.() ?? true)
      .then((ready) => {
        if (!ready) return;
        captureForumTopicTitle(rawUpdate);
      })
      .catch((err) => {
        log.warn('Telegram forum-topic tap failed', { err });
      });
    return [...(Array.isArray(tasks) ? tasks : []), titleWork];
  };
}
