import type { ApprovalHandler } from '../../shared/contracts/approval-handler.js';
import { getMessagingGroup } from '../../shared/db/messaging-groups.js';
import { getDeliveryAdapter } from '../../core/delivery/delivery.js';
import { log } from '../../shared/log.js';
import { governanceLocale, governanceText } from './localization.js';

export const handleRetiredNmemGovernanceDecision: ApprovalHandler = async (ctx) => {
  const locale = governanceLocale(ctx.payload.locale);
  const messagingGroup = ctx.session.messaging_group_id ? getMessagingGroup(ctx.session.messaging_group_id) : null;
  const adapter = getDeliveryAdapter();
  if (messagingGroup && adapter) {
    try {
      await adapter.deliver(
        messagingGroup.channel_type,
        messagingGroup.platform_id,
        ctx.session.thread_id,
        'chat',
        JSON.stringify({ text: governanceText(locale, 'auditDelivery.retired', {}) }),
      );
    } catch (error) {
      log.warn('nMem governance retirement notice delivery failed', {
        sessionId: ctx.session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    wake: false,
    auditStatus: 'rejected',
    auditSummary: 'nMem governance was retired on 2026-10-23; the decision was not applied.',
  };
};
