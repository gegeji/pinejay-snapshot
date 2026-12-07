import { writeMessageOut } from '../../core/db/messages-out.js';
import { newId } from '@shared/ids.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function generateId(): string {
  return newId('msg');
}

export const createAgent = defineTool({
  name: 'create_agent',
  description:
    'Create a long-lived companion sub-agent (research assistant, task manager, specialist) — the name becomes your destination for it. Admin-only. Fire-and-forget.',
  input: z.object({
    name: z.string().describe('Human-readable name (also becomes your destination name for this agent)'),
    instructions: z
      .string()
      .optional()
      .describe('CLAUDE.md content for the new agent (personality, role, instructions)'),
  }),
  async handler({ name, instructions }) {
    if (!name) return err('name is required');

    const requestId = generateId();
    writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({
        action: 'create_agent',
        requestId,
        name,
        instructions: instructions || null,
      }),
    });

    log(`create_agent: ${requestId} → "${name}"`);
    return ok(`Creating agent "${name}". You will be notified when it is ready.`);
  },
});

registerModuleTools('agents', 'agent-to-agent', [createAgent]);
