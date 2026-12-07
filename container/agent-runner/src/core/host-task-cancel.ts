import fs from 'fs';
import path from 'path';

import { getOutboundDb } from './db/connection.js';
import { getRuntimeContext } from './runtime-context.js';

export const HOST_TASK_CANCEL_REQUEST_FILE = '.host-task-cancel.json';
export const HOST_TASK_CANCEL_ACK_KEY = 'host_task_cancel_ack';

export interface CurrentTaskTurn {
  classification: 'task' | string;
  taskId?: string | null;
}
export interface HostTaskCancelRequest {
  requestId: string;
  sessionId: string;
  incarnationId: string;
  taskId: string;
}

export function readCurrentTaskCancelRequest(sessionRoot: string, turn: CurrentTaskTurn): HostTaskCancelRequest | null {
  let request: unknown;
  try {
    request = JSON.parse(fs.readFileSync(path.join(sessionRoot, HOST_TASK_CANCEL_REQUEST_FILE), 'utf8'));
  } catch {
    return null;
  }
  if (!request || typeof request !== 'object') return null;
  const value = request as Record<string, unknown>;
  const runtime = getRuntimeContext();
  if (
    !['requestId', 'sessionId', 'incarnationId', 'taskId'].every((key) => typeof value[key] === 'string' && value[key])
  )
    return null;
  if (value.sessionId !== runtime.sessionId || value.incarnationId !== runtime.incarnationId) return null;
  if (turn.classification !== 'task' || turn.taskId !== value.taskId) return null;
  return {
    requestId: value.requestId as string,
    sessionId: value.sessionId as string,
    incarnationId: value.incarnationId as string,
    taskId: value.taskId as string,
  };
}

export function acknowledgeHostTaskCancel(request: HostTaskCancelRequest, result: 'cancelled' | 'not-current'): void {
  const acknowledgedAt = new Date().toISOString();
  getOutboundDb()
    .prepare('INSERT OR REPLACE INTO session_state (key,value,updated_at) VALUES (?,?,?)')
    .run(HOST_TASK_CANCEL_ACK_KEY, JSON.stringify({ ...request, result, acknowledgedAt }), acknowledgedAt);
}
