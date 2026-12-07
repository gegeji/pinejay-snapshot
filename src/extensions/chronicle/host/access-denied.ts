import { recordRuntimeEvent } from '../../../shared/db/runtime-events.js';
import { log } from '../../../shared/log.js';

export type ChronicleAccessRoute = 'bridge-write' | 'bridge-query' | 'outbound-command';

export function recordChronicleAccessDenied(input: {
  agentGroupId: string;
  sessionId: string;
  route: ChronicleAccessRoute;
  op: string;
  reason: string;
  messageId?: string | null;
}): void {
  log.warn('chronicle access denied', input);
  try {
    recordRuntimeEvent({
      severity: 'warn',
      summary: `chronicle ${input.op} refused for ${input.agentGroupId}: ${input.reason}`,
      agentGroupId: input.agentGroupId,
      sessionId: input.sessionId,
      detail: {
        kind: 'chronicle.access-denied',
        route: input.route,
        op: input.op,
        reason: input.reason,
        messageId: input.messageId ?? null,
      },
    });
  } catch (err) {
    log.warn('chronicle access-denied event write failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

const CLAIMED_ACTOR_LIMIT = 80;

export function recordChronicleActorOverridden(input: {
  agentGroupId: string;
  sessionId: string;
  route: 'bridge-write' | 'outbound-command';
  op: string;
  claimedActor: string;
  actor: string;
  messageId?: string | null;
}): void {
  const claimedActor = input.claimedActor.slice(0, CLAIMED_ACTOR_LIMIT);
  log.warn('chronicle write actor overridden', { ...input, claimedActor });
  try {
    recordRuntimeEvent({
      severity: 'warn',
      summary: `chronicle ${input.op} from ${input.agentGroupId} claimed actor '${claimedActor}'; signed as '${input.actor}'`,
      agentGroupId: input.agentGroupId,
      sessionId: input.sessionId,
      detail: {
        kind: 'chronicle.actor-overridden',
        route: input.route,
        op: input.op,
        claimedActor,
        actor: input.actor,
        messageId: input.messageId ?? null,
      },
    });
  } catch (err) {
    log.warn('chronicle actor-overridden event write failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
