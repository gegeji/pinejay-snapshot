import { findQuestionResponse, markCompleted } from '../../core/db/messages-in.js';
import { writeMessageOut } from '../../core/db/messages-out.js';
import { getSessionRouting } from '../../core/db/session-routing.js';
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

function routing() {
  return getSessionRouting();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const ASK_USER_QUESTION_MAX_WAIT_SECONDS = 280;

export async function handleAskUserQuestion(
  args: AskUserQuestionInput,
  waitForNextPoll: (ms: number) => Promise<void> = sleep,
  signal?: AbortSignal,
) {
  const { title, question, options: rawOptions } = args;
  const timeout = Math.min(args.timeout || 300, ASK_USER_QUESTION_MAX_WAIT_SECONDS) * 1000;
  if (!title || !question || !rawOptions.length) {
    return err('title, question, and options are required');
  }

  const options = rawOptions.map((o) => {
    if (typeof o === 'string') return { label: o, selectedLabel: o, value: o };
    return {
      label: o.label,
      selectedLabel: o.selectedLabel ?? o.label,
      value: o.value ?? o.label,
    };
  });

  const questionId = generateId();
  const r = routing();

  writeMessageOut({
    id: questionId,
    kind: 'chat-sdk',
    platform_id: r.platform_id,
    channel_type: r.channel_type,
    thread_id: r.thread_id,
    content: JSON.stringify({
      type: 'ask_question',
      questionId,
      title,
      question,
      options,
    }),
  });

  log(`ask_user_question: ${questionId} → "${question}" [${options.join(', ')}]`);

  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      log(`ask_user_question cancelled: ${questionId}`);
      return err(`Question ${questionId} was cancelled by the client before an answer arrived`);
    }
    const response = findQuestionResponse(questionId);

    if (response) {
      const parsed = JSON.parse(response.content);
      markCompleted([response.id]);

      log(`ask_user_question response: ${questionId} → ${parsed.selectedOption}`);
      return ok(parsed.selectedOption);
    }

    await waitForNextPoll(1000);
  }

  log(`ask_user_question timeout: ${questionId}`);
  return err(
    `Question timed out after ${timeout / 1000}s (questionId ${questionId}). The card stays clickable; a later click ` +
      `arrives as a new question_response message for this questionId. Do not act on the card's proposal until then.`,
  );
}

const askUserQuestionInput = z.object({
  title: z.string().describe('Short card title shown above the question'),
  question: z.string().describe('The question to ask'),
  options: z
    .array(
      z.xor([
        z.string(),
        z.object({
          label: z.string(),
          selectedLabel: z.string().optional(),
          value: z.string().optional(),
        }),
      ]),
    )
    .describe('Options for the user to choose from (string or {label, selectedLabel?, value?})'),
  timeout: z
    .number()
    .optional()
    .describe(`Timeout in seconds (default and maximum: ${ASK_USER_QUESTION_MAX_WAIT_SECONDS})`),
});

export type AskUserQuestionInput = z.infer<typeof askUserQuestionInput>;

export const askUserQuestion = defineTool({
  name: 'ask_user_question',
  description: `Ask the user a multiple-choice question and wait for their response. This is a blocking call — execution pauses until the user responds or the timeout expires (at most ${ASK_USER_QUESTION_MAX_WAIT_SECONDS} s). A click after the timeout arrives later as a question_response message with the same questionId. Provide a short card title (e.g. "Confirm deletion") and an array of options — each option may be a plain string (used as both button label and result value) or an object { label, selectedLabel?, value? } where selectedLabel is the text shown on the card after the user clicks.`,
  input: askUserQuestionInput,
  handler: (input, ctx) => handleAskUserQuestion(input, sleep, ctx.signal),
});

export const sendCard = defineTool({
  name: 'send_card',
  description: 'Send a structured card (interactive or display-only) to the current conversation.',
  input: z.object({
    card: z
      .record(z.string(), z.unknown())
      .describe('Card structure with title, description, and optional children/actions'),
    fallbackText: z.string().optional().describe('Text fallback for platforms without card support'),
  }),
  async handler({ card, fallbackText }) {
    if (!card) return err('card is required');

    const id = generateId();
    const r = routing();

    writeMessageOut({
      id,
      kind: 'chat-sdk',
      platform_id: r.platform_id,
      channel_type: r.channel_type,
      thread_id: r.thread_id,
      content: JSON.stringify({ type: 'card', card, fallbackText: fallbackText || '' }),
    });

    log(`send_card: ${id}`);
    return ok(`Card sent (id: ${id})`);
  },
});

registerModuleTools('interactive', null, [askUserQuestion, sendCard]);
