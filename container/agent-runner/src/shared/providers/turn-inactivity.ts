import type { ClassifiedError } from './types.js';

export const TURN_INACTIVITY_TIMEOUT_MS = 8 * 60 * 1000;
const MIN_TURN_INACTIVITY_TIMEOUT_MS = 60 * 1000;
const MAX_TURN_INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000;

export function resolveTurnInactivityTimeoutMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_TURN_INACTIVITY_TIMEOUT_MS) {
    return TURN_INACTIVITY_TIMEOUT_MS;
  }
  return Math.min(Math.floor(value), MAX_TURN_INACTIVITY_TIMEOUT_MS);
}

export function turnInactivityTimeoutMessage(timeoutMs: number): string {
  return `⚠️ 本轮连续 ${Math.round(timeoutMs / 1000)} 秒没有新的模型/工具活动(通常是模型后端连接中断所致),已终止并将自动重试。`;
}

export function turnInactivityTimeoutError(timeoutMs: number): ClassifiedError {
  const err = new Error(turnInactivityTimeoutMessage(timeoutMs)) as Error & Partial<ClassifiedError>;
  err.classification = 'network';
  return err as ClassifiedError;
}
