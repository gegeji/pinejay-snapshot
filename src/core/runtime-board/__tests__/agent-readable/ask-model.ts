import Anthropic from '@anthropic-ai/sdk';
import { z, type ZodSchema } from 'zod';

let _client: Anthropic | null = null;

function getClient(): Anthropic {
  if (!_client) _client = new Anthropic();
  return _client;
}

function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) return fenced[1].trim();
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) return text.slice(firstBrace, lastBrace + 1);
  return text;
}

export async function askAgent<T>(apiAnswersJson: string, question: string, schema: ZodSchema<T>): Promise<T> {
  const resp = await getClient().messages.create({
    model: process.env.AGENT_TEST_MODEL ?? 'claude-haiku-4-5',
    max_tokens: 1024,
    system:
      'You are a diagnostic agent for a self-hosted assistant. You read its web panel through the panel HTTP API. ' +
      'Given the JSON answers of the API requests you made, answer the question. ' +
      'Return JSON only, matching the requested shape. No prose.',
    messages: [{ role: 'user', content: `PANEL API ANSWERS:\n${apiAnswersJson}\n\nQUESTION:\n${question}` }],
  });

  const text = resp.content
    .filter((c): c is Extract<typeof c, { type: 'text' }> => c.type === 'text')
    .map((c) => c.text)
    .join('');

  const parsed: unknown = JSON.parse(extractJson(text));
  return schema.parse(parsed);
}

export const StuckDeliveryAnswer = z.object({
  items: z.array(
    z.object({
      sessionId: z.string(),
      reason: z.string(),
    }),
  ),
});
export type StuckDeliveryAnswer = z.infer<typeof StuckDeliveryAnswer>;

export const StaleHeartbeatAnswer = z.object({
  items: z.array(
    z.object({
      sessionId: z.string(),
    }),
  ),
});
export type StaleHeartbeatAnswer = z.infer<typeof StaleHeartbeatAnswer>;

export const TopErrorAgentGroupAnswer = z.object({
  agentGroupId: z.string(),
  kinds: z.array(z.string()),
});
export type TopErrorAgentGroupAnswer = z.infer<typeof TopErrorAgentGroupAnswer>;
