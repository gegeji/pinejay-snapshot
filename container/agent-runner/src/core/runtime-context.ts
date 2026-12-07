interface RuntimeContext {
  agentGroupId: string;
  sessionId: string;
  incarnationId: string;
}

const DEFAULT_INCARNATION_ID = 'legacy-incarnation';

let _ctx: RuntimeContext | null = null;

export function getRuntimeContext(): RuntimeContext {
  if (_ctx) return _ctx;
  _ctx = {
    agentGroupId: process.env.NANOCLAW_AGENT_GROUP_ID ?? '',
    sessionId: process.env.NANOCLAW_SESSION_ID ?? '',
    incarnationId: process.env.NANOCLAW_CONTAINER_INCARNATION_ID ?? DEFAULT_INCARNATION_ID,
  };
  return _ctx;
}

export function initTestRuntimeContext(ctx: Partial<RuntimeContext>): void {
  _ctx = {
    agentGroupId: ctx.agentGroupId ?? 'test-agent-group',
    sessionId: ctx.sessionId ?? 'test-session',
    incarnationId: ctx.incarnationId ?? 'test-incarnation',
  };
}

export function clearTestRuntimeContext(): void {
  _ctx = null;
}
