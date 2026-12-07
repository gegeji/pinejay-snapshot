import { mayResolveApproval } from '../../core/approvals/primitive.js';
import type { ChannelCallback, ChannelCallbackContext } from '../../shared/contracts/channel-callback.js';
import { deletePendingApproval, getPendingApproval } from '../../shared/db/sessions.js';
import { log } from '../../shared/log.js';
import { noticeCopy } from '../../shared/notifications/notice-copy.js';
import { OPS_ALERT_SILENCE_ACTION, silenceIssues, type OpsAlertSilencePayload } from './silence.js';

export const OPS_ALERT_CALLBACK_PREFIX = 'opsa:';

const copy = noticeCopy.opsAlert;

export function silenceCallbackData(approvalId: string): string {
  return `${OPS_ALERT_CALLBACK_PREFIX}${approvalId}:6h`;
}

export async function handleSilenceCallback(ctx: ChannelCallbackContext): Promise<void> {
  const match = /^opsa:(appr-[\w-]+):6h$/.exec(ctx.callback.data);
  if (!match) return;
  const identity = await ctx.authorize('ops-alerts silence');
  if (!identity) return;

  const approvalId = match[1]!;
  const pending = getPendingApproval(approvalId);
  if (!pending || pending.action !== OPS_ALERT_SILENCE_ACTION) {
    await ctx.toast(copy.staleToast, true);
    return;
  }
  if (!mayResolveApproval(identity.senderUserId, pending.agent_group_id)) {
    await ctx.toast(copy.notAdmin, true);
    return;
  }
  let payload: Partial<OpsAlertSilencePayload>;
  try {
    payload = JSON.parse(pending.payload) as Partial<OpsAlertSilencePayload>;
  } catch {
    await ctx.toast(copy.staleToast, true);
    return;
  }
  const keys = Array.isArray(payload.issueKeys) ? payload.issueKeys.filter((key) => typeof key === 'string') : [];
  const outcome = silenceIssues(keys, 'silence_6h', identity.senderUserId, payload);
  if (!outcome.ok) {
    log.error('ops-alerts: silence button failed', { approvalId, error: outcome.error });
    await ctx.toast(copy.failedToast, true);
    return;
  }
  deletePendingApproval(approvalId);

  const remaining = (ctx.callback.message.reply_markup?.inline_keyboard ?? [])
    .map((row) => row.filter((button) => !button.callback_data?.startsWith(OPS_ALERT_CALLBACK_PREFIX)))
    .filter((row) => row.length > 0);
  await ctx.editMessageReplyMarkup({
    chat_id: ctx.callback.message.chat.id,
    message_id: ctx.callback.message.message_id,
    reply_markup: { inline_keyboard: remaining },
  });
  await ctx.toast(copy.silencedToast);
}

export const opsAlertSilenceCallback: ChannelCallback = Object.freeze({
  prefix: OPS_ALERT_CALLBACK_PREFIX,
  handle: handleSilenceCallback,
});
