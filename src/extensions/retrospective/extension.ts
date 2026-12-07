import type { HostCommand } from '../../shared/contracts/host-command.js';
import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { log } from '../../shared/log.js';
import { suggestionsBoardRoute } from './board-routes.js';
import { createReviewCallback } from './digest-callback.js';
import { learnedInstructionFragment } from './learned-fragment.js';
import { retiredVerificationReportKind, retrospectiveReportKind } from './report.js';
import {
  retiredWriteApprovalContribution,
  retiredWriteApprovalDeliveryContribution,
} from './retired-write-approval.js';
import { expireSuggestions } from './suggestions.js';
import { createRetrospectiveUpkeep } from './upkeep.js';

export function runSuggestionExpiry({ now }: { now: Date }): void {
  const expired = expireSuggestions(now);
  if (expired.length > 0) log.info('retrospective: expired unanswered suggestions', { count: expired.length });
}

export const retiredReviewCommand: HostCommand = {
  name: '/review',
  adminOnly: true,
  handle(ctx) {
    ctx.reply('会话复盘已下线。跨会话的回顾由 Hermes 推送到 soul 频道。', 'review-retired');
  },
};

export const retiredCuratorCommand: HostCommand = {
  name: '/curator',
  adminOnly: true,
  handle(ctx) {
    ctx.reply('Skill 整理器已删除，不再检查或归档 Skill。', 'curator-retired');
  },
};

export const retrospectiveHostExtension = defineHostExtension({
  id: 'retrospective',
  setup(api) {
    api.registerOutboundKind(retrospectiveReportKind());
    api.registerOutboundKind(retiredVerificationReportKind);
    api.registerCommand(retiredReviewCommand);
    api.registerCommand(retiredCuratorCommand);
    api.contributeInstructionFragment(learnedInstructionFragment);
    api.contributeContainerConfig({ name: 'review fork', trustedTimeoutTools: ['review_fork'] });
    api.registerSweepJob({
      name: 'retrospective-suggestion-expiry',
      failureLabel: 'retrospective suggestion expiry failed',
      run: runSuggestionExpiry,
    });
    api.registerChannelCallback(createReviewCallback());
    api.registerBoardRoute(suggestionsBoardRoute);
    api.registerSweepJob({
      name: 'retrospective-upkeep',
      failureLabel: 'retrospective upkeep failed',
      run: createRetrospectiveUpkeep(),
    });
    api.addApprovalActions(retiredWriteApprovalContribution);
    api.addDeliveryActions(retiredWriteApprovalDeliveryContribution);
  },
});
