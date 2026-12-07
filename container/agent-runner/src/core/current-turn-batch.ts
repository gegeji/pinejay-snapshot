import type { SetCurrentTurnInput } from './db/current-turn.js';
import type { MessageInRow } from './db/messages-in.js';

export interface CurrentTurnAnnotations {
  readonly learningAnchorId?: string;
}

export function currentTurnAnnotations(annotations: Readonly<Record<string, unknown>>): CurrentTurnAnnotations {
  const anchor = annotations.learningAnchorId;
  return typeof anchor === 'string' && anchor ? { learningAnchorId: anchor } : {};
}

export function currentTurnForBatch(
  messages: readonly MessageInRow[],
  sessionId: string,
  turnId: string,
  startedAt: string,
  annotations: CurrentTurnAnnotations = {},
): SetCurrentTurnInput {
  const owners = messages.filter((message) => message.trigger === 1);
  const { learningAnchorId } = annotations;
  if (owners.length !== 1) {
    return {
      classification: 'ambiguous',
      sessionId,
      turnId,
      taskIds: owners.filter((message) => message.kind === 'task').map((message) => message.id),
      learningAnchorId,
      contributorIds: messages.map((message) => message.id),
      startedAt,
    };
  }

  const owner = owners[0];
  if (owner.kind === 'task') {
    return {
      classification: 'task',
      sessionId,
      turnId,
      taskId: owner.id,
      taskIds: [owner.id],
      seriesId: owner.series_id,
      inReplyTo: owner.id,
      contributorIds: messages.map((message) => message.id),
      startedAt,
    };
  }

  return {
    classification: 'chat',
    sessionId,
    turnId,
    inReplyTo: owner.id,
    learningAnchorId,
    taskIds: [],
    contributorIds: messages.map((message) => message.id),
    startedAt,
  };
}
