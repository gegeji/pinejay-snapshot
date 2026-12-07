import path from 'path';
import fs from 'fs';

import type { DeliveryActionContext, DeliveryActionSession } from '../../shared/contracts/delivery-action.js';
import { hermesGroupDir, hermesHost } from './host-context.js';
import { appendHermesFeedback } from './run-store.js';
import { HERMES_FEEDBACK_KINDS, type HermesFeedbackKind } from '../../shared/contracts/shared/hermes-feedback.js';

const VALID_KINDS = new Set<HermesFeedbackKind>(HERMES_FEEDBACK_KINDS);

export interface HermesFeedbackActionPayload {
  kind?: unknown;
  observation_id?: unknown;
  text?: unknown;
  hermes_group_dir?: unknown;
}

export interface HermesFeedbackActionContext {
  hermesGroupDir: string;
  sourceAgentGroupId: string;
  operationId?: string | null;
  now: Date;
}

export function handleHermesFeedbackAction(
  payload: HermesFeedbackActionPayload,
  context: HermesFeedbackActionContext,
): { recorded: true } {
  if (context.sourceAgentGroupId !== 'soul_agent') {
    throw new Error('record_hermes_feedback is only accepted from soul_agent');
  }

  if (typeof payload.kind !== 'string' || !VALID_KINDS.has(payload.kind as HermesFeedbackKind)) {
    throw new Error('invalid Hermes feedback kind');
  }

  const operationId = context.operationId ?? null;
  if (operationId && hasFeedbackOperation(context.hermesGroupDir, operationId)) {
    return { recorded: true };
  }

  appendHermesFeedback(context.hermesGroupDir, {
    ts: context.now.toISOString(),
    operation_id: operationId,
    source_agent_group_id: context.sourceAgentGroupId,
    kind: payload.kind as HermesFeedbackKind,
    observation_id: typeof payload.observation_id === 'string' ? payload.observation_id : null,
    text: typeof payload.text === 'string' ? payload.text.slice(0, 2000) : '',
  });

  return { recorded: true };
}

function hasFeedbackOperation(hermesGroupDir: string, operationId: string): boolean {
  const logPath = path.join(hermesGroupDir, 'feedback-log.md');
  if (!fs.existsSync(logPath)) return false;

  for (const line of fs.readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { operation_id?: unknown };
      if (row.operation_id === operationId) return true;
    } catch {
      continue;
    }
  }
  return false;
}

export async function handleHermesFeedbackDeliveryAction(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  context: DeliveryActionContext,
): Promise<void> {
  const { install, settings } = hermesHost.get();
  const groupDir =
    typeof content.hermes_group_dir === 'string' && settings.get('NODE_ENV', { source: 'process' }) === 'test'
      ? content.hermes_group_dir
      : hermesGroupDir(install);

  handleHermesFeedbackAction(content, {
    hermesGroupDir: groupDir,
    sourceAgentGroupId: session.agent_group_id,
    operationId: context.messageId,
    now: new Date(),
  });
}
