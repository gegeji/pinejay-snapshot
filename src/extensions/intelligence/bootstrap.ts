import type { HostAgentCapabilities, HostSessionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { nextCronRun } from '../../core/scheduling/backend-task-bootstrap.js';

const INTELLIGENCE_AGENT_GROUP_ID = 'system_intelligence';

interface IntelligenceTask {
  id: string;
  recurrence: string;
  prompt: string;
}

const INTELLIGENCE_TASKS: IntelligenceTask[] = [];

export interface IntelligenceBootstrapResult {
  sessionId: string;
  insertedTaskIds: string[];
}

export function bootstrapIntelligence(
  host: { agent: Pick<HostAgentCapabilities, 'runTask'>; sessions: Pick<HostSessionCapabilities, 'resolve'> },
  timezone: string,
): IntelligenceBootstrapResult {
  const { sessionId } = host.sessions.resolve(INTELLIGENCE_AGENT_GROUP_ID, { kind: 'backend' });

  const insertedTaskIds: string[] = [];
  for (const task of INTELLIGENCE_TASKS) {
    const { created } = host.agent.runTask(INTELLIGENCE_AGENT_GROUP_ID, {
      session: { kind: 'session', sessionId },
      id: task.id,
      prompt: task.prompt,
      processAfter: nextCronRun(task.recurrence, 'intelligence', timezone),
      recurrence: task.recurrence,
      dedupe: 'live-series',
    });
    if (created) insertedTaskIds.push(task.id);
  }
  return { sessionId, insertedTaskIds };
}
