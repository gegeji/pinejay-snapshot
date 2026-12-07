import type { HostAgentCapabilities } from '../../shared/contracts/host-capabilities.js';
import type { DeliveryActionContribution, DeliveryActionHandler } from '../../shared/contracts/delivery-action.js';
import { log } from '../../shared/log.js';
import { dispatch } from '../../core/cli/dispatch.js';
import type { RequestFrame } from '../../shared/contracts/shared/ncl-frame.js';

const handleCliRequest =
  (notify: HostAgentCapabilities['notify']): DeliveryActionHandler =>
  async (content, session, _context) => {
    const requestId = content.requestId as string;
    const command = content.command as string;
    const args = (content.args as Record<string, unknown>) ?? {};

    if (!requestId || !command) {
      log.warn('cli_request missing requestId or command', { sessionId: session.id });
      return;
    }

    const req: RequestFrame = { id: requestId, command, args };
    const ctx = {
      caller: 'agent' as const,
      sessionId: session.id,
      agentGroupId: session.agent_group_id,
      messagingGroupId: session.messaging_group_id ?? '',
    };

    log.info('CLI request from agent', { requestId, command, sessionId: session.id });

    const response = await dispatch(req, ctx);

    await notify(
      session.agent_group_id,
      session.id,
      {
        id: `cli-resp-${requestId}`,
        kind: 'system',
        content: JSON.stringify({
          type: 'cli_response',
          requestId,
          frame: response,
        }),
      },
      { trigger: false },
    );

    log.info('CLI response written', { requestId, ok: response.ok, sessionId: session.id });
  };

export function createCliDeliveryActionContribution(
  notify: HostAgentCapabilities['notify'],
): DeliveryActionContribution {
  return {
    componentId: 'cli',
    actions: [{ action: 'cli_request', handler: handleCliRequest(notify) }],
  };
}
