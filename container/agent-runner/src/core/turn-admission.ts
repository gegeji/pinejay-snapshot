import type { MessageInRow } from './db/messages-in.js';
import { isRunnerCommand } from './formatter.js';

export function needsDedicatedTurn(msg: MessageInRow): boolean {
  return taskSuppressesResultText(msg);
}

export function taskSuppressesResultText(msg: MessageInRow): boolean {
  if (msg.kind !== 'task') return false;
  try {
    const content = JSON.parse(msg.content) as { suppress_result_text?: unknown };
    return content.suppress_result_text === true;
  } catch {
    return false;
  }
}

export function splitDeferredDedicatedTurn(messages: MessageInRow[]): {
  run: MessageInRow[];
  deferred: MessageInRow[];
} {
  const deferred = messages.filter((m) => needsDedicatedTurn(m));
  if (deferred.length === 0) return { run: messages, deferred: [] };
  const others = messages.filter((m) => !needsDedicatedTurn(m));
  if (!others.some((m) => m.trigger === 1)) return { run: messages, deferred: [] };
  return { run: others, deferred };
}

export const _testOnly_splitDeferredDedicatedTurn = splitDeferredDedicatedTurn;

function shouldDeferFollowUpsForDedicatedTurn(
  turnIsDedicated: boolean,
  pending: MessageInRow[],
  pipelineKinds: ReadonlySet<string>,
): boolean {
  if (!turnIsDedicated) return false;
  return pending.some((m) => isConversational(m, pipelineKinds));
}

function isConversational(message: MessageInRow, pipelineKinds: ReadonlySet<string>): boolean {
  return message.kind !== 'system' && !pipelineKinds.has(message.kind);
}

export const _testOnly_shouldDeferFollowUpsForDedicatedTurn = shouldDeferFollowUpsForDedicatedTurn;

function shouldDeferFollowUpsForTaskTurn(
  turnIsTaskOwned: boolean,
  pending: MessageInRow[],
  pipelineKinds: ReadonlySet<string>,
): boolean {
  if (!turnIsTaskOwned) return false;
  return pending.some((m) => isConversational(m, pipelineKinds));
}

function shouldDeferFollowUpsToFreshTurn(pending: MessageInRow[], pipelineKinds: ReadonlySet<string>): boolean {
  return pending.some((m) => isConversational(m, pipelineKinds));
}

export const _testOnly_shouldDeferFollowUpsToFreshTurn = shouldDeferFollowUpsToFreshTurn;

export type FollowUpDeferReason =
  'task-arrived' | 'dedicated-turn' | 'task-owned-turn' | 'slash-command' | 'fresh-turn';

export type FollowUpAdmission = { action: 'defer'; reason: FollowUpDeferReason } | { action: 'pass' };

export interface FollowUpTurnFlags {
  turnIsDedicated: boolean;
  turnIsTaskOwned: boolean;
  pipelineKinds: ReadonlySet<string>;
}

export function followUpAdmission(pending: MessageInRow[], turnFlags: FollowUpTurnFlags): FollowUpAdmission {
  if (pending.some((m) => m.kind === 'task')) {
    return { action: 'defer', reason: 'task-arrived' };
  }
  if (shouldDeferFollowUpsForDedicatedTurn(turnFlags.turnIsDedicated, pending, turnFlags.pipelineKinds)) {
    return { action: 'defer', reason: 'dedicated-turn' };
  }
  if (shouldDeferFollowUpsForTaskTurn(turnFlags.turnIsTaskOwned, pending, turnFlags.pipelineKinds)) {
    return { action: 'defer', reason: 'task-owned-turn' };
  }
  if (pending.some((m) => isRunnerCommand(m))) {
    return { action: 'defer', reason: 'slash-command' };
  }
  if (shouldDeferFollowUpsToFreshTurn(pending, turnFlags.pipelineKinds)) {
    return { action: 'defer', reason: 'fresh-turn' };
  }
  return { action: 'pass' };
}
