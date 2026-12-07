import { z } from 'zod';

import { HERMES_FEEDBACK_KINDS } from '@shared/hermes-feedback.js';

import { writeMessageOut } from '../../core/db/messages-out.js';
import { newId } from '@shared/ids.js';
import { registerModuleTools } from './server.js';
import { defineTool, ok, type McpToolDefinition } from './types.js';

const recordHermesFeedbackInput = z.object({
  kind: z.enum(HERMES_FEEDBACK_KINDS),
  observation_id: z.string().optional().describe('The Hermes observation this feedback is about (optional).'),
  text: z.string().optional().describe('Free-text nuance/correction. Expected for elaborate/free_text.'),
});

export type RecordHermesFeedbackInput = z.infer<typeof recordHermesFeedbackInput>;

export async function handleRecordHermesFeedback(args: RecordHermesFeedbackInput) {
  const payload: Record<string, unknown> = { action: 'record_hermes_feedback', kind: args.kind };
  if (args.observation_id) {
    payload.observation_id = args.observation_id;
  }
  if (args.text) {
    payload.text = args.text;
  }
  writeMessageOut({
    id: newId('hermes-feedback'),
    kind: 'system',
    content: JSON.stringify(payload),
  });
  return ok(`hermes feedback recorded (kind=${args.kind})`);
}

export const recordHermesFeedback = defineTool({
  name: 'record_hermes_feedback',
  description:
    "soul_agent only: record how a Hermes weekly self-understanding observation landed. kind: 'positive' (resonated / accurate), 'negative' (off-base), 'elaborate' (partly right — add the nuance in text), or 'free_text' (standalone note). observation_id ties the feedback to a specific Hermes observation; text carries the correction or nuance.",
  input: recordHermesFeedbackInput,
  handler: handleRecordHermesFeedback,
});

export const hermesFeedbackTools: McpToolDefinition[] = [recordHermesFeedback];

registerModuleTools('hermes-feedback', 'hermes', hermesFeedbackTools);
