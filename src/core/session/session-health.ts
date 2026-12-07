import type { HeartbeatSnapshot } from './session-heartbeat.js';

export interface SessionHealthInput {
  sessionId: string;
  agentGroupId: string;
  logicalChannelId: string | null;
  container: {
    status: string;
    incarnationId: string | null;
    heartbeat: HeartbeatSnapshot;
  };
  inbound: { pendingDue: number; pendingFuture: number; processing: number };
  outbound: {
    undelivered: number;
    retryingDelivery: number;
    cancelledDelivery: number;
    failedDelivery: number;
  };
  lastMessages: Array<{
    id: string;
    seq: number | null;
    status: string;
    replyStatus?: string;
    attachmentStatuses?: string[];
  }>;
}

export function summarizeSessionHealth(input: SessionHealthInput): string {
  const lines = [
    `session: ${input.sessionId}`,
    `agent: ${input.agentGroupId}`,
    `logical_channel: ${input.logicalChannelId ?? 'none'}`,
    'container:',
    `  status: ${input.container.status}`,
    `  incarnation_id: ${input.container.incarnationId ?? 'none'}`,
    `  heartbeat_valid: ${input.container.heartbeat.validForCurrentIncarnation}`,
    `  heartbeat_status: ${input.container.heartbeat.status}`,
    'inbound:',
    `  pending_due: ${input.inbound.pendingDue}`,
    `  pending_future: ${input.inbound.pendingFuture}`,
    `  processing: ${input.inbound.processing}`,
    'outbound:',
    `  undelivered: ${input.outbound.undelivered}`,
    `  retrying_delivery: ${input.outbound.retryingDelivery}`,
    `  cancelled_delivery: ${input.outbound.cancelledDelivery}`,
    `  failed_delivery: ${input.outbound.failedDelivery}`,
  ];

  if (input.lastMessages.length > 0) {
    lines.push('last_messages:');
    for (const msg of input.lastMessages) {
      const details = [
        `id=${msg.id}`,
        `seq=${msg.seq ?? 'none'}`,
        `status=${msg.status}`,
        msg.replyStatus ? `reply=${msg.replyStatus}` : null,
        msg.attachmentStatuses?.length ? `attachments=${msg.attachmentStatuses.join(',')}` : null,
      ].filter(Boolean);
      lines.push(`  - ${details.join(' ')}`);
    }
  }

  return lines.join('\n');
}
