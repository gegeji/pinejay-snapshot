import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { closeSessionDb, getInboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { findQuestionResponse } from '../../core/db/messages-in.js';
import { getUndeliveredMessages } from '../../core/db/messages-out.js';
import { ASK_USER_QUESTION_MAX_WAIT_SECONDS, askUserQuestion, handleAskUserQuestion, sendCard } from './interactive.js';
import { resultText } from './test-helpers.js';

async function yieldToResponseWriter(): Promise<void> {}

function writeQuestionResponse(questionId: string, selectedOption: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES ($id, $seq, 'chat-sdk', datetime('now'), 'pending', $content)`,
    )
    .run({
      $id: `resp-${questionId}`,
      $seq: 1,
      $content: JSON.stringify({ questionId, selectedOption }),
    });
}

describe('ask_user_question', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  it('rejects a call missing title, question, or options', async () => {
    expect((await askUserQuestion.handler({ question: 'q', options: ['a'] })).isError).toBe(true);
    expect((await askUserQuestion.handler({ title: 't', options: ['a'] })).isError).toBe(true);
    expect((await askUserQuestion.handler({ title: 't', question: 'q', options: [] })).isError).toBe(true);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('writes the question card with string options normalized to {label,selectedLabel,value}', async () => {
    const pending = handleAskUserQuestion(
      {
        title: 'Confirm',
        question: 'Proceed?',
        options: ['Yes', 'No'],
        timeout: 5,
      },
      yieldToResponseWriter,
    );

    const [card] = getUndeliveredMessages();
    const cardContent = JSON.parse(card.content);
    expect(cardContent.type).toBe('ask_question');
    expect(cardContent.options).toEqual([
      { label: 'Yes', selectedLabel: 'Yes', value: 'Yes' },
      { label: 'No', selectedLabel: 'No', value: 'No' },
    ]);

    writeQuestionResponse(cardContent.questionId, 'Yes');
    const result = await pending;
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toBe('Yes');
  });

  it('normalizes an object option, defaulting selectedLabel/value to label when absent', async () => {
    const pending = handleAskUserQuestion(
      {
        title: 'Confirm',
        question: 'Delete?',
        options: [{ label: 'Delete' }, { label: 'Keep', selectedLabel: '✓ Kept', value: 'keep' }],
        timeout: 5,
      },
      yieldToResponseWriter,
    );
    const [card] = getUndeliveredMessages();
    const cardContent = JSON.parse(card.content);
    expect(cardContent.options).toEqual([
      { label: 'Delete', selectedLabel: 'Delete', value: 'Delete' },
      { label: 'Keep', selectedLabel: '✓ Kept', value: 'keep' },
    ]);

    writeQuestionResponse(cardContent.questionId, 'keep');
    const result = await pending;
    expect(resultText(result)).toBe('keep');
  });

  it('marks the answered inbound row completed so a re-check never re-answers the same question', async () => {
    const pending = handleAskUserQuestion(
      { title: 't', question: 'q', options: ['a'], timeout: 5 },
      yieldToResponseWriter,
    );
    const [card] = getUndeliveredMessages();
    const { questionId } = JSON.parse(card.content);
    writeQuestionResponse(questionId, 'a');
    await pending;

    expect(findQuestionResponse(questionId)).toBeUndefined();
  });

  it.each(['record', 'revise', 'cancel'])(
    'returns the confirmation button value %s for the current question',
    async (selected) => {
      const options =
        selected === 'cancel'
          ? [
              { label: '是，不同的事', value: 'record' },
              { label: '否，不录入', value: 'cancel' },
            ]
          : [
              { label: '是，记录', value: 'record' },
              { label: '否，修改', value: 'revise' },
            ];
      const pending = handleAskUserQuestion(
        { title: '确认记录', question: '2026-03-02 12:30，阅读，30 分钟', options, timeout: 5 },
        yieldToResponseWriter,
      );
      const [card] = getUndeliveredMessages();
      const question = JSON.parse(card.content);
      expect(question.question).toBe('2026-03-02 12:30，阅读，30 分钟');
      expect(question.options.map((o: { value: string }) => o.value)).toEqual(options.map((o) => o.value));
      writeQuestionResponse(question.questionId, selected);
      const result = await pending;
      expect(result.isError).toBeFalsy();
      expect(resultText(result)).toBe(selected);
      expect(findQuestionResponse(question.questionId)).toBeUndefined();
    },
  );

  it('times out and returns an error when no response arrives before the deadline', async () => {
    const result = await handleAskUserQuestion(
      {
        title: 't',
        question: 'q',
        options: ['a'],
        timeout: 0.001,
      },
      yieldToResponseWriter,
    );
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('timed out');
  });

  it('caps a long requested wait below the client tool timeout and names the questionId', async () => {
    let clock = Date.now();
    const now = spyOn(Date, 'now').mockImplementation(() => clock);
    let polls = 0;
    try {
      const result = await handleAskUserQuestion(
        { title: '确认记录', question: '2026-03-02 12:30，阅读，30 分钟', options: ['record', 'revise'], timeout: 1800 },
        async (ms) => {
          polls++;
          clock += ms;
        },
      );
      const [card] = getUndeliveredMessages();
      const { questionId } = JSON.parse(card.content);
      expect(polls).toBe(ASK_USER_QUESTION_MAX_WAIT_SECONDS);
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain(`after ${ASK_USER_QUESTION_MAX_WAIT_SECONDS}s`);
      expect(resultText(result)).toContain(questionId);
      expect(resultText(result)).toContain('question_response');
    } finally {
      now.mockRestore();
    }
  });

  it('stops waiting when the client cancels and leaves a later click for the poll loop', async () => {
    const controller = new AbortController();
    const result = await handleAskUserQuestion(
      { title: 't', question: 'q', options: ['record', 'revise'], timeout: 5 },
      async () => controller.abort(),
      controller.signal,
    );
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('cancelled');

    const [card] = getUndeliveredMessages();
    const { questionId } = JSON.parse(card.content);
    writeQuestionResponse(questionId, 'record');
    expect(findQuestionResponse(questionId)?.id).toBe(`resp-${questionId}`);
  });
});

describe('send_card', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  it('requires a card', async () => {
    const result = await sendCard.handler({});
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Invalid arguments for send_card: card');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('writes the card with an optional fallbackText defaulted to empty string', async () => {
    const result = await sendCard.handler({ card: { title: 'Summary' } });
    expect(result.isError).toBeFalsy();
    const [written] = getUndeliveredMessages();
    const content = JSON.parse(written.content);
    expect(content).toEqual({ type: 'card', card: { title: 'Summary' }, fallbackText: '' });
  });

  it('carries fallbackText through when provided', async () => {
    await sendCard.handler({ card: { title: 'Summary' }, fallbackText: 'plain text version' });
    const [written] = getUndeliveredMessages();
    expect(JSON.parse(written.content).fallbackText).toBe('plain text version');
  });
});
