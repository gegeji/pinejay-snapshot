import { dispatch, CLI_COMMAND_APPROVAL_ACTION } from '../../core/cli/dispatch.js';
import type { ApprovalActionContribution, ApprovalHandler } from '../../shared/contracts/approval-handler.js';
import type { CallerContext, RequestFrame } from '../../shared/contracts/shared/ncl-frame.js';

const handleCliCommandApproval: ApprovalHandler = async ({ payload, notify }) => {
  const frame = payload.frame as RequestFrame;
  const callerContext = parseCallerContext(payload.callerContext) ?? { caller: 'host' };
  const response = await dispatch(frame, callerContext, { approved: true });

  if (response.ok) {
    const data = typeof response.data === 'string' ? response.data : JSON.stringify(response.data, null, 2);
    notify(`Your \`ncl ${frame.command}\` request was approved and executed.\n\n${data}`);
  } else {
    notify(`Your \`ncl ${frame.command}\` request was approved but failed: ${response.error.message}`);
  }
};

export const cliApprovalContribution: ApprovalActionContribution = Object.freeze({
  componentId: 'cli',
  actions: Object.freeze([
    { action: CLI_COMMAND_APPROVAL_ACTION, handle: handleCliCommandApproval, handledValues: ['approve'] },
  ]),
});

function parseCallerContext(value: unknown): CallerContext | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (record.caller === 'host') return { caller: 'host' };
  if (
    record.caller === 'agent' &&
    typeof record.sessionId === 'string' &&
    typeof record.agentGroupId === 'string' &&
    typeof record.messagingGroupId === 'string'
  ) {
    return {
      caller: 'agent',
      sessionId: record.sessionId,
      agentGroupId: record.agentGroupId,
      messagingGroupId: record.messagingGroupId,
    };
  }
  return undefined;
}
