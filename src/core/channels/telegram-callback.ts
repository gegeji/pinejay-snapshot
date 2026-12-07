import type {
  AnswerCallbackQueryArgs,
  ChannelCallback,
  ChannelCallbackContext,
  ChannelCallbackIdentity,
  EditMessageReplyMarkupArgs,
  EditMessageTextArgs,
  InlineKeyboard,
  TelegramCallbackQuery,
} from '../../shared/contracts/channel-callback.js';
import { canAccessAgentGroup } from '../permissions/access.js';
import { getMessagingGroupAgents, getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';
import { getOwners } from '../permissions/db/user-roles.js';
import { log } from '../../shared/log.js';

export type { AnswerCallbackQueryArgs, EditMessageReplyMarkupArgs, EditMessageTextArgs, TelegramCallbackQuery };

export interface HandlerArgs {
  callback: TelegramCallbackQuery;
  editMessageReplyMarkup: (args: EditMessageReplyMarkupArgs) => Promise<unknown>;
  editMessageText?: (args: EditMessageTextArgs) => Promise<unknown>;
  answerCallbackQuery: (args: AnswerCallbackQueryArgs) => Promise<unknown>;
  now?: () => string;
  authDeps?: AuthDeps;
  callbacks?: readonly ChannelCallback[];
}

export interface AuthDeps {
  getMessagingGroupByPlatform(channelType: string, platformId: string): { id: string; is_group: number } | undefined;
  getAgentGroupIdsForMessagingGroup(messagingGroupId: string): string[];
  getOwnerUserIds(): string[];
  canAccessAgentGroup(userId: string, agentGroupId: string): boolean;
}

function defaultAuthDeps(): AuthDeps {
  return {
    getMessagingGroupByPlatform: (channelType, platformId) => getMessagingGroupByPlatform(channelType, platformId),
    getAgentGroupIdsForMessagingGroup: (messagingGroupId) =>
      getMessagingGroupAgents(messagingGroupId).map((mga) => mga.agent_group_id),
    getOwnerUserIds: () => getOwners().map((r) => r.user_id),
    canAccessAgentGroup: (userId, agentGroupId) => canAccessAgentGroup(userId, agentGroupId).allowed === true,
  };
}

function userIdFromCallback(from: TelegramCallbackQuery['from']): string {
  return `telegram:${from.id}`;
}

function authorizeFeedbackCallback(args: {
  senderUserId: string;
  isDm: boolean;
  channelType: string;
  platformId: string;
  deps: AuthDeps;
}): { ok: true } | { ok: false; reason: string } {
  const { senderUserId, isDm, channelType, platformId, deps } = args;
  const mg = deps.getMessagingGroupByPlatform(channelType, platformId);
  if (!mg) return { ok: false, reason: 'unknown_messaging_group' };

  const ownerIds = deps.getOwnerUserIds();
  if (ownerIds.includes(senderUserId)) return { ok: true };

  if (isDm) {
    if (ownerIds.length === 0) return { ok: false, reason: 'no_owner_registered' };
    return { ok: false, reason: 'dm_sender_not_owner' };
  }

  const agentGroupIds = deps.getAgentGroupIdsForMessagingGroup(mg.id);
  if (agentGroupIds.length === 0) return { ok: false, reason: 'no_wired_agent_group' };
  for (const agentGroupId of agentGroupIds) {
    if (deps.canAccessAgentGroup(senderUserId, agentGroupId)) return { ok: true };
  }
  return { ok: false, reason: 'group_sender_not_member' };
}

async function ackUi(
  args: HandlerArgs,
  reply_markup: { inline_keyboard: InlineKeyboard },
  toastText?: string,
): Promise<void> {
  try {
    await args.editMessageReplyMarkup({
      chat_id: args.callback.message.chat.id,
      message_id: args.callback.message.message_id,
      reply_markup,
    });
  } catch (err) {
    log.warn('telegram-callback edit reply markup failed', { err, messageId: args.callback.message.message_id });
  }
  if (toastText !== undefined) {
    try {
      await args.answerCallbackQuery({ callback_query_id: args.callback.id, text: toastText, show_alert: false });
    } catch (err) {
      log.warn('telegram-callback answerCallbackQuery failed', { err, id: args.callback.id });
    }
  }
}

async function ackToastOnly(args: HandlerArgs, toastText: string, show_alert = false): Promise<void> {
  try {
    await args.answerCallbackQuery({ callback_query_id: args.callback.id, text: toastText, show_alert });
  } catch (err) {
    log.warn('telegram-callback answerCallbackQuery failed', { err, id: args.callback.id });
  }
}

async function authorizeCallbackOrReject(args: HandlerArgs, logLabel: string): Promise<ChannelCallbackIdentity | null> {
  const deps = args.authDeps ?? defaultAuthDeps();
  const senderUserId = userIdFromCallback(args.callback.from);

  const chatType = args.callback.message.chat.type;
  const isDm = chatType === 'private' || (chatType === undefined && args.callback.message.chat.id > 0);
  const platformId = `telegram:${args.callback.message.chat.id}`;
  const auth = authorizeFeedbackCallback({
    senderUserId,
    isDm,
    channelType: 'telegram',
    platformId,
    deps,
  });
  if (!auth.ok) {
    log.warn(logLabel, {
      senderUserId,
      isDm,
      platformId,
      reason: auth.reason,
    });
    await ackToastOnly(args, '⚠ 无权限');
    return null;
  }
  return { senderUserId, isDm, platformId };
}

let installedCallbacks: readonly ChannelCallback[] = Object.freeze([]);

export function installTelegramCallbacks(callbacks: readonly ChannelCallback[]): void {
  installedCallbacks = Object.freeze([...callbacks]);
}

function findCallback(callbacks: readonly ChannelCallback[], data: string): ChannelCallback | undefined {
  return callbacks.find((callback) => data.startsWith(callback.prefix));
}

export function isClaimedTelegramCallback(data: string): boolean {
  return findCallback(installedCallbacks, data) !== undefined;
}

export async function handleTelegramCallback(args: HandlerArgs): Promise<void> {
  const owner = findCallback(args.callbacks ?? installedCallbacks, args.callback.data);
  if (!owner) return;
  const context: ChannelCallbackContext = {
    callback: args.callback,
    senderUserId: userIdFromCallback(args.callback.from),
    now: () => (args.now ?? (() => new Date().toISOString()))(),
    editMessageReplyMarkup: (value) => args.editMessageReplyMarkup(value),
    editMessageText: args.editMessageText,
    answerCallbackQuery: async (value) => {
      try {
        return await args.answerCallbackQuery(value);
      } catch (err) {
        log.warn('telegram-callback answerCallbackQuery failed', { err, id: args.callback.id });
        return undefined;
      }
    },
    authorize: (logLabel) => authorizeCallbackOrReject(args, logLabel),
    isInstallOwner: () =>
      (args.authDeps ?? defaultAuthDeps()).getOwnerUserIds().includes(userIdFromCallback(args.callback.from)),
    toast: (text, showAlert) => ackToastOnly(args, text, showAlert),
    replaceKeyboard: (keyboard, toastText) => ackUi(args, keyboard, toastText),
  };
  await owner.handle(context);
}
