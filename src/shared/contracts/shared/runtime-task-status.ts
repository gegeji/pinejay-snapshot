export const KNOWN_RUNTIME_TASK_STATUSES = ['pending', 'paused', 'completed', 'failed', 'processing'] as const;

export type RuntimeTaskStatus = (typeof KNOWN_RUNTIME_TASK_STATUSES)[number] | 'unrecognized';

export function parseRuntimeTaskStatus(raw: string): RuntimeTaskStatus {
  return (KNOWN_RUNTIME_TASK_STATUSES as readonly string[]).includes(raw) ? (raw as RuntimeTaskStatus) : 'unrecognized';
}
