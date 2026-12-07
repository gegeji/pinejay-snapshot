import type { MessageInRow } from '../../core/db/messages-in.js';

export function learningAnchorForBatch(owners: MessageInRow[]): string | undefined {
  for (let i = owners.length - 1; i >= 0; i--) {
    if (owners[i].kind !== 'task') return owners[i].id;
  }
  return undefined;
}
