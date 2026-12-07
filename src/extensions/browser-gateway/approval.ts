import { recordAuditEvent } from '../../shared/db/audit-events.js';
import { getGrant, markGrantApproved, markGrantRejected } from './browser-gateway-grants.js';
import type { ApprovalActionContribution, ApprovalHandler } from '../../shared/contracts/approval-handler.js';

const handleBrowserGatewayForeground: ApprovalHandler = async (ctx) => {
  const payload = ctx.payload as { token?: unknown; decision?: unknown };

  if (typeof payload.token !== 'string') {
    ctx.notify('browser_gateway_foreground approval payload is missing a token; cannot resolve grant.');
    return;
  }
  const grant = getGrant(payload.token);
  if (!grant) {
    ctx.notify(`browser_gateway_foreground approval: grant ${payload.token} not found.`);
    return;
  }

  const decision = payload.decision === 'reject' ? 'reject' : 'approve';
  if (decision === 'approve') {
    const ok = markGrantApproved(grant.token);
    auditResolve(ctx, grant, ok ? 'approved' : 'no-op', 'approve');
    ctx.notify(
      ok
        ? `Browser foreground approval granted for ${grant.site} / ${grant.command}. Retry with foreground_token=${grant.token}.`
        : `browser_gateway_foreground approval: grant ${grant.token} was already resolved.`,
    );
  } else {
    const ok = markGrantRejected(grant.token);
    auditResolve(ctx, grant, ok ? 'rejected' : 'no-op', 'reject');
    ctx.notify(
      ok
        ? `Browser foreground approval rejected for ${grant.site} / ${grant.command}.`
        : `browser_gateway_foreground approval: grant ${grant.token} was already resolved.`,
    );
  }
};

export const browserGatewayApprovalContribution: ApprovalActionContribution = Object.freeze({
  componentId: 'browser-gateway',
  actions: Object.freeze([
    { action: 'browser_gateway_foreground', handle: handleBrowserGatewayForeground, handledValues: ['approve'] },
  ]),
});

function auditResolve(
  ctx: {
    session: { id: string; agent_group_id: string; messaging_group_id: string | null };
    userId: string;
  },
  grant: { token: string; site: string; command: string },
  result: 'approved' | 'rejected' | 'no-op',
  decision: 'approve' | 'reject',
): void {
  recordAuditEvent({
    actorKind: 'user',
    actorId: ctx.userId || 'unknown-admin',
    action: 'browser_gateway_foreground_decision',
    status: result === 'no-op' ? 'failed' : 'succeeded',
    targetKind: 'browser_gateway_grant',
    targetId: grant.token,
    sessionId: ctx.session.id,
    agentGroupId: ctx.session.agent_group_id,
    messagingGroupId: ctx.session.messaging_group_id,
    summary: `browser_gateway_foreground ${decision}d for ${grant.site}/${grant.command}`,
    metadata: { decision, result, site: grant.site, command: grant.command },
  });
}
