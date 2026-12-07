import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { CallToolResult } from '@modelcontextprotocol/server';

import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { setCurrentTurn } from '../../core/db/current-turn.js';
import { getUndeliveredMessages } from '../../core/db/messages-out.js';
import { sendMessage } from './core.js';
import { PROACTIVE_DAILY_LIMIT, proactiveSendsToday } from './proactive-turn.js';
import { resultText } from './test-helpers.js';

let seq = 0;

function task(id: string, content: Record<string, unknown>, route = ['telegram', 'telegram:42', null]): void {
  seq += 2;
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id,seq,kind,timestamp,status,process_after,trigger,channel_type,platform_id,thread_id,content)
       VALUES (?,?,'task',?,'pending',?,1,?,?,?,?)`,
    )
    .run(id, seq, new Date().toISOString(), new Date().toISOString(), ...route, JSON.stringify(content));
}

function turnOf(taskId: string): void {
  setCurrentTurn({ classification: 'task', sessionId: 's1', taskId, inReplyTo: taskId });
}

const isError = (result: CallToolResult) => result.isError === true;
const textOf = resultText;

beforeEach(() => {
  initTestSessionDb();
  const inbound = getInboundDb();
  inbound
    .prepare(
      "INSERT INTO session_routing (id,channel_type,platform_id,thread_id) VALUES (1,'telegram','telegram:-100','1')",
    )
    .run();
  inbound
    .prepare(
      "INSERT INTO destinations (name,display_name,type,channel_type,platform_id) VALUES ('general','General','channel','telegram','telegram:-100')",
    )
    .run();
});

afterEach(() => {
  closeSessionDb();
});

describe('proactive sends', () => {
  it('go to the task route, the private chat, and refuse another destination', async () => {
    task('wake-1', { prompt: '[Mail check]', proactive: 'mail-wake', suppress_result_text: true });
    turnOf('wake-1');
    expect(
      isError(await sendMessage.handler({ text: 'Report deadline moved', basis: '查了什么：课程平台的通知' })),
    ).toBe(false);
    const refused = await sendMessage.handler({ to: 'general', text: 'Also here' });
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toContain('only to the private chat');
    const rows = getUndeliveredMessages();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ platform_id: 'telegram:42', in_reply_to: 'wake-1', thread_id: null });
    expect(JSON.parse(rows[0].content)).toEqual({
      text: 'Report deadline moved\n\n查了什么：课程平台的通知',
      body: 'Report deadline moved',
      basis: '查了什么：课程平台的通知',
    });
  });

  it('stop at the daily limit across mail checks and quiet follow-ups, and say how many went out', async () => {
    for (let i = 0; i < PROACTIVE_DAILY_LIMIT; i++) {
      const id = `p-${i}`;
      task(id, { prompt: 'x', proactive: i % 2 ? 'follow-up' : 'mail-wake' });
      turnOf(id);
      expect(isError(await sendMessage.handler({ text: `message ${i}` }))).toBe(false);
    }
    expect(proactiveSendsToday()).toBe(PROACTIVE_DAILY_LIMIT);
    task('p-last', { prompt: 'x', proactive: 'follow-up' });
    turnOf('p-last');
    const refused = await sendMessage.handler({ text: 'one too many' });
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toContain(`${PROACTIVE_DAILY_LIMIT} went out today`);

    turnOf('p-0');
    expect(isError(await sendMessage.handler({ text: 'message 0' }))).toBe(false);

    task('reminder', { prompt: 'remind me' }, ['telegram', 'telegram:-100', '1']);
    turnOf('reminder');
    expect(isError(await sendMessage.handler({ text: 'Your reminder' }))).toBe(false);
    const last = getUndeliveredMessages().at(-1)!;
    expect(last).toMatchObject({ platform_id: 'telegram:-100', in_reply_to: 'reminder' });
  });

  it('count the messages recorded here from a mail check run and those the Host counted elsewhere', async () => {
    seq += 2;
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id,seq,kind,timestamp,status,trigger,content) VALUES (?,?,'chat',?,'pending',0,?)`,
      )
      .run('rec-1', seq, new Date().toISOString(), JSON.stringify({ text: 'r', proactive_record: 'mail-wake' }));
    expect(proactiveSendsToday()).toBe(1);
    task('wake-2', { prompt: '[Mail check]', proactive: 'mail-wake', proactive_sent_today: PROACTIVE_DAILY_LIMIT - 1 });
    turnOf('wake-2');
    const refused = await sendMessage.handler({ text: 'over the limit' });
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toContain(`${PROACTIVE_DAILY_LIMIT} went out today`);
  });

  it('counts only today, in the user time zone', async () => {
    task('old', { prompt: 'x', proactive: 'mail-wake' });
    turnOf('old');
    await sendMessage.handler({ text: 'yesterday' });
    getOutboundDb().prepare("UPDATE messages_out SET timestamp = '2000-01-01T00:00:00.000Z'").run();
    expect(proactiveSendsToday()).toBe(0);
  });
});
