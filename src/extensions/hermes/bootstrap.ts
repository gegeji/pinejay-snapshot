import type { HostAgentCapabilities, HostSessionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { nextCronRun } from '../../core/scheduling/backend-task-bootstrap.js';

const HERMES_AGENT_GROUP_ID = 'hermes_agent';
const HERMES_TASK_ID = 'hermes-weekly-self-understanding';
const HERMES_RECURRENCE = '0 10 * * *';

export interface HermesBootstrapResult {
  sessionId: string;
  insertedTaskIds: string[];
}

export function bootstrapHermes(
  host: { agent: Pick<HostAgentCapabilities, 'runTask'>; sessions: Pick<HostSessionCapabilities, 'resolve'> },
  timezone: string,
): HermesBootstrapResult {
  const { sessionId } = host.sessions.resolve(HERMES_AGENT_GROUP_ID, { kind: 'backend' });
  const { created } = host.agent.runTask(HERMES_AGENT_GROUP_ID, {
    session: { kind: 'session', sessionId },
    id: HERMES_TASK_ID,
    prompt:
      'Hermes prewake hook has not prepared a bundle yet. If you see this exact prompt, report a failed Hermes bootstrap/prewake integration and do not send any user-facing message.',
    processAfter: nextCronRun(HERMES_RECURRENCE, 'Hermes', timezone),
    recurrence: HERMES_RECURRENCE,
    dedupe: 'live-series',
  });
  return { sessionId, insertedTaskIds: created ? [HERMES_TASK_ID] : [] };
}
