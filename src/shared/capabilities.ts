import { UNAVAILABLE_CAPABILITIES } from './config.js';
import { capabilityUnavailableMessage, type CapabilityName } from './contracts/shared/capabilities.js';
import { recordRuntimeEvent } from './db/runtime-events.js';

export class CapabilityUnavailableError extends Error {
  readonly code = 'CAPABILITY_UNAVAILABLE' as const;

  constructor(readonly capability: CapabilityName) {
    super(capabilityUnavailableMessage(capability));
    this.name = 'CapabilityUnavailableError';
  }
}

export function isCapabilityAvailable(capability: CapabilityName): boolean {
  return !UNAVAILABLE_CAPABILITIES.has(capability);
}

export interface CapabilityInvocation {
  entryPoint: string;
  operation: string;
  agentGroupId?: string | null;
  sessionId?: string | null;
}

export function recordCapabilityUnavailable(capability: CapabilityName, invocation: CapabilityInvocation): void {
  recordRuntimeEvent({
    severity: 'warn',
    summary: capabilityUnavailableMessage(capability),
    agentGroupId: invocation.agentGroupId ?? undefined,
    sessionId: invocation.sessionId ?? undefined,
    detail: {
      kind: 'capability.unavailable-invoked',
      capability,
      entryPoint: invocation.entryPoint,
      operation: invocation.operation,
      error: capabilityUnavailableMessage(capability),
    },
  });
}

export function assertCapability(capability: CapabilityName, invocation: CapabilityInvocation): void {
  if (isCapabilityAvailable(capability)) return;
  recordCapabilityUnavailable(capability, invocation);
  throw new CapabilityUnavailableError(capability);
}
