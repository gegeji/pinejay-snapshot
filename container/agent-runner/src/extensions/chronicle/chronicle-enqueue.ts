import { randomUUID } from 'node:crypto';

import { writeMessageOut } from '../../core/db/messages-out.js';

export interface ChronicleEnqueueBody {
  op: string;
  argv: string[];
  actor: string;
}

export function enqueueChronicleCommand(body: ChronicleEnqueueBody): string {
  const msgId = randomUUID();
  writeMessageOut({
    id: msgId,
    kind: 'chronicle_command',
    content: JSON.stringify({ op: body.op, argv: body.argv, actor: body.actor }),
  });
  return msgId;
}
