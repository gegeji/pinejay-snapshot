import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SessionChatTurn } from '../../shared/contracts/host-capabilities.js';
import {
  ASSISTANT_REPLY_TIMEOUT_MS,
  CheckAssistantUnavailableError,
  CHECK_ASSISTANT_RULES_FILE,
  CONTEXT_HEADER,
  createCheckAssistant,
  lastUnanswered,
  readCheckAssistantRules,
  type CheckAssistantDeps,
} from './check-assistant.js';
import { CHECK_VIEW_OPS, checkAssistantSaid } from './db/check-views.js';
import { unsaidAnswer } from './panel/agent-write-route.js';
import { getReadonlyDb, getWritableDb } from './db/connection.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './db/test-support.js';
import { addClarificationRequest, reopenClarificationRequest } from './db/writes-topics.js';

let testDir: string;
beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('check-assistant-'));
});
afterEach(() => teardownChronicleTestDb(testDir));

const db = () => getWritableDb();

function request(): number {
  const f = Number(
    db()
      .prepare(
        `INSERT INTO fragments (raw_text, conversation_date, created_at) VALUES ('示例壬今天来了。', '2000-01-03', '2000-01-03T00:00:00Z')`,
      )
      .run().lastInsertRowid,
  );
  const e = Number(
    db()
      .prepare(
        `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated) VALUES ('person', '示例壬', '示例壬', '2000-01-03', '2000-01-03')`,
      )
      .run().lastInsertRowid,
  );
  return addClarificationRequest(
    {
      requestType: 'person_gender',
      riskLevel: 'low',
      question: '示例壬是男是女？',
      sourceFragmentIds: JSON.stringify([f]),
      relatedEntityIds: JSON.stringify([e]),
    },
    'compiler',
  ).id;
}

function host() {
  let clock = Date.parse('2000-01-05T00:00:00Z');
  const sessions = new Map<string, { id: string; containerRunning: boolean; turns: SessionChatTurn[] }>();
  const status = new Map<string, string>();
  const sent: Array<{ threadId: string; text: string }> = [];
  const closed: string[] = [];
  const events: unknown[] = [];
  const control = { submitFails: false, wakes: true, starts: true };
  let ids = 0;
  const deps: CheckAssistantDeps = {
    readDb: () => getReadonlyDb(),
    apply: async ({ op, argv, actor }) => {
      try {
        const run = CHECK_VIEW_OPS[op as keyof typeof CHECK_VIEW_OPS];
        return { ok: true, stdout: run(argv, actor).message, durationMs: 0 };
      } catch (err) {
        return { ok: false, code: 'CHRONICLE_INVALID_INPUT', error: String(err) };
      }
    },
    session: (threadId) => {
      const s = sessions.get(threadId);
      return s ? { id: s.id, containerRunning: s.containerRunning } : null;
    },
    submit: async (threadId, text) => {
      if (control.submitFails) throw new Error('web channel not ready');
      let s = sessions.get(threadId);
      if (!s) {
        s = { id: `sess-${++ids}`, containerRunning: false, turns: [] };
        sessions.set(threadId, s);
      }
      if (control.starts) s.containerRunning = true;
      const id = `msg-${++ids}`;
      s.turns.push({ role: 'user', text, timestamp: new Date(clock).toISOString() });
      status.set(id, 'pending');
      sent.push({ threadId, text });
      return id;
    },
    turns: (sessionId) => [...sessions.values()].find((s) => s.id === sessionId)?.turns ?? [],
    inboundStatus: (_sessionId, messageId) => status.get(messageId) ?? 'missing',
    wake: async (sessionId) => {
      const s = [...sessions.values()].find((x) => x.id === sessionId);
      if (s && control.wakes) s.containerRunning = true;
      return control.wakes;
    },
    close: (sessionId) => {
      closed.push(sessionId);
      for (const [thread, s] of sessions) if (s.id === sessionId) sessions.delete(thread);
    },
    broadcast: (_threadId, message) => events.push(message),
    rules: () => '# 示例规则\n只给自己这条请求交界面。',
    now: () => clock,
  };
  const reply = (threadId: string, text: string) => {
    const s = sessions.get(threadId)!;
    for (const [id, st] of status) if (st === 'pending') status.set(id, 'completed');
    s.turns.push({ role: 'assistant', text, timestamp: new Date(clock).toISOString() });
  };
  return {
    deps,
    sessions,
    status,
    sent,
    closed,
    events,
    control,
    reply,
    tick: (ms: number) => (clock += ms),
  };
}

describe('the rules the assistant works by', () => {
  it('reach it inside the first message, since it has no tool to read a file', async () => {
    const rules = readCheckAssistantRules(process.cwd());
    expect(rules).toContain('## 你能做什么');
    const id = request();
    const h = host();
    const assistant = createCheckAssistant({ ...h.deps, rules: () => rules });
    await assistant.open(id);
    const context = h.sent[0]!.text;
    expect(context).toContain(rules);
    expect(context.indexOf('## 工作说明')).toBeLessThan(context.indexOf('## 材料'));
    expect(context).not.toContain('/workspace/');
    expect(context).not.toContain('ASSIST.md');
  });

  it('make opening fail as unavailable when the rules file cannot be read', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'assist-rules-'));
    try {
      const id = request();
      const h = host();
      const assistant = createCheckAssistant({ ...h.deps, rules: () => readCheckAssistantRules(empty) });
      expect((await assistant.open(id)).state).toBe('unavailable');
      expect((await assistant.open(id)).state).toBe('unavailable');
      expect(h.sent).toEqual([]);
      const fixed = createCheckAssistant({ ...h.deps, rules: () => '# 示例规则' });
      expect((await fixed.open(id)).state).toBe('online');
      expect(h.sent).toHaveLength(1);
      expect(() => readCheckAssistantRules(empty)).toThrow(CheckAssistantUnavailableError);
      fs.mkdirSync(path.dirname(path.join(empty, CHECK_ASSISTANT_RULES_FILE)), { recursive: true });
      fs.writeFileSync(path.join(empty, CHECK_ASSISTANT_RULES_FILE), '  \n');
      expect(() => readCheckAssistantRules(empty)).toThrow(CheckAssistantUnavailableError);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('the check assistant of a request', () => {
  it('is not started until the page opens; opening starts one session with the material, shared by every window', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    expect(assistant.view(id)).toMatchObject({ state: 'none', turns: [], logs: [] });
    const [a, b] = await Promise.all([assistant.open(id), assistant.open(id)]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.threadId).toBe(`check:${id}`);
    const context = h.sent[0]!.text;
    expect(context.startsWith(CONTEXT_HEADER)).toBe(true);
    for (const part of ['示例壬是男是女？', '示例壬今天来了。', '原语：', '块：', '页面现在的视图'])
      expect(context).toContain(part);
    expect(a.state).toBe('online');
    expect(b.state).toBe('online');
    expect(a.turns).toEqual([]);
    await assistant.open(id);
    expect(h.sent).toHaveLength(1);
  });

  it('turns a page action into one line, works on it, and shows the last exchange without the material', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    await assistant.open(id);
    h.reply(`check:${id}`, '材料看过了。');
    const working = await assistant.say(id, '补充：是女的');
    expect(h.sent.at(-1)!.text).toBe('补充：是女的');
    expect(working).toMatchObject({ state: 'online', working: true });
    h.reply(`check:${id}`, '好，改成女性。左边的改动已更新。');
    const done = assistant.view(id);
    expect(done.working).toBe(false);
    expect(done.turns.map((t) => [t.role, t.text])).toEqual([
      ['assistant', '材料看过了。'],
      ['user', '是女的'],
      ['assistant', '好，改成女性。左边的改动已更新。'],
    ]);
  });

  it('waits when the page is left, and comes online again when the page returns', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    await assistant.open(id);
    h.reply(`check:${id}`, '看过了。');
    h.sessions.get(`check:${id}`)!.containerRunning = false;
    expect(assistant.view(id).state).toBe('standby');
    expect((await assistant.open(id)).state).toBe('online');
    expect(h.sent).toHaveLength(1);
  });

  it('ends once the request is settled: the conversation goes into its history and the session closes', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    await assistant.open(id);
    await assistant.say(id, '补充：是女的');
    h.reply(`check:${id}`, '好。');
    db().prepare(`UPDATE clarification_requests SET status = 'user_unknown' WHERE id = ?`).run(id);
    await assistant.end(id);
    expect(h.closed).toEqual(['sess-1']);
    const ended = assistant.view(id);
    expect(ended.state).toBe('ended');
    expect(ended.logs).toEqual([
      expect.objectContaining({
        reason: '标为不清楚',
        turns: [expect.objectContaining({ role: 'user', text: '是女的' }), expect.objectContaining({ text: '好。' })],
      }),
    ]);
    expect(h.events.at(-1)).toEqual({ event: 'check-assistant', state: 'ended' });
    await expect(assistant.say(id, '补充：再看看')).rejects.toThrow('CHECK_ALREADY_HANDLED');
  });

  it('starts over after the answer is undone and the request opens again, carrying the earlier points', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    await assistant.open(id);
    await assistant.say(id, '补充：伯婆也算他们家的');
    h.reply(`check:${id}`, '成员加上伯婆。');
    db().prepare(`UPDATE clarification_requests SET status = 'resolved' WHERE id = ?`).run(id);
    await assistant.end(id);
    reopenClarificationRequest(id, '用户撤销了这次回答', 'panel:u');
    expect(assistant.view(id)).toMatchObject({ state: 'none' });
    await assistant.open(id);
    const context = h.sent.at(-1)!.text;
    expect(context.startsWith(CONTEXT_HEADER)).toBe(true);
    expect(context).toContain('之前和用户的对话要点');
    expect(context).toContain('用户：伯婆也算他们家的');
    expect(context).toContain('助手最后说：成员加上伯婆。');
  });

  it('ends a session whose request was settled elsewhere the next time the page reads it', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    await assistant.open(id);
    db().prepare(`UPDATE clarification_requests SET status = 'resolved' WHERE id = ?`).run(id);
    expect(assistant.view(id).state).toBe('ended');
    await new Promise((r) => setTimeout(r, 0));
    expect(h.closed).toEqual(['sess-1']);
  });

  it('is unavailable when it cannot be reached, cannot take a line then, and comes back on retry', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    h.control.submitFails = true;
    expect((await assistant.open(id)).state).toBe('unavailable');
    expect(assistant.view(id).state).toBe('unavailable');
    await expect(assistant.say(id, '补充：x')).rejects.toBeInstanceOf(CheckAssistantUnavailableError);
    h.control.submitFails = false;
    expect((await assistant.retry(id)).state).toBe('online');
    expect(h.sent).toHaveLength(1);
  });

  it('is unavailable when its container does not start, when a message fails, or when no answer comes in time', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    await assistant.open(id);
    h.reply(`check:${id}`, '看过了。');
    h.sessions.get(`check:${id}`)!.containerRunning = false;
    h.control.wakes = false;
    expect((await assistant.open(id)).state).toBe('unavailable');
    h.control.wakes = true;
    expect((await assistant.retry(id)).state).toBe('online');

    await assistant.say(id, '补充：一');
    const [failed] = [...h.status.entries()].filter(([, s]) => s === 'pending').map(([k]) => k);
    h.status.set(failed!, 'failed');
    expect(assistant.view(id).state).toBe('unavailable');
    await assistant.retry(id);
    expect(h.sent.at(-1)!.text).toBe('补充：一');
    expect(assistant.view(id)).toMatchObject({ state: 'online', working: true });
    h.tick(ASSISTANT_REPLY_TIMEOUT_MS + 1);
    expect(assistant.view(id)).toMatchObject({ state: 'unavailable', working: false });
  });

  it('is unavailable at once when the model call fails, without showing the error as a reply', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    await assistant.open(id);
    h.reply(
      `check:${id}`,
      "API Error: Server is temporarily limiting requests · All outlets exhausted starting at 'claude-oauth'",
    );
    const view = assistant.view(id);
    expect(view.state).toBe('unavailable');
    expect(view.turns).toEqual([]);
  });

  it('after a model error, retry sends the line that got no answer again', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    await assistant.open(id);
    h.reply(`check:${id}`, '看过了。');
    await assistant.say(id, '补充：伯婆也算他们家的');
    h.reply(`check:${id}`, 'API Error: Server is temporarily limiting requests');
    expect(assistant.view(id).state).toBe('unavailable');
    h.tick(1000);
    const again = await assistant.retry(id);
    expect(h.sent.at(-1)!.text).toBe('补充：伯婆也算他们家的');
    expect(h.sent.filter((m) => m.text === '补充：伯婆也算他们家的')).toHaveLength(2);
    expect(again).toMatchObject({ state: 'online', working: true });
  });

  it('a retry after the Host lost track of the failure still finds the unanswered line', async () => {
    const id = request();
    const h = host();
    const first = createCheckAssistant(h.deps);
    await first.open(id);
    h.reply(`check:${id}`, '看过了。');
    await first.say(id, '补充：再查一次');
    h.reply(`check:${id}`, 'API Error: overloaded');
    const restarted = createCheckAssistant(h.deps);
    await restarted.retry(id);
    expect(h.sent.at(-1)!.text).toBe('补充：再查一次');
  });
});

describe('reading the conversation', () => {
  const turn = (role: 'user' | 'assistant', text: string) => ({ role, text, timestamp: '2000-01-05T00:00:00Z' });

  it('finds the last line no real reply followed', () => {
    expect(lastUnanswered([turn('user', '补充：一'), turn('assistant', '好。')])).toBeNull();
    expect(lastUnanswered([turn('user', '补充：一'), turn('assistant', 'API Error: x')])).toBe('补充：一');
    expect(lastUnanswered([turn('assistant', '好。'), turn('user', '补充：二')])).toBe('补充：二');
  });
});

describe("the user's own words", () => {
  const view = (answer: string) => JSON.stringify({ blocks: [{ kind: 'choice', options: [{ id: 'a', answer }] }] });

  it('keeps only what the user typed, per session, and it survives a Host restart', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    await assistant.open(id);
    await assistant.say(id, '补充：伯婆也算他们家的', '伯婆也算他们家的');
    await assistant.say(id, '选了「另一种可能」：示例乙是侄女，按这个说法拟改动');
    expect(checkAssistantSaid(getReadonlyDb(), 'sess-1')).toEqual(['伯婆也算他们家的']);
    const restarted = createCheckAssistant(h.deps);
    await restarted.say(id, '回答追问「是谁？」：是表姐', '是表姐');
    expect(checkAssistantSaid(getReadonlyDb(), 'sess-1')).toEqual(['伯婆也算他们家的', '是表姐']);
    expect(checkAssistantSaid(getReadonlyDb(), 'sess-other')).toEqual([]);
  });

  it('never lets text the assistant wrote count as the user, whatever symbols it holds', async () => {
    const id = request();
    const h = host();
    const assistant = createCheckAssistant(h.deps);
    await assistant.open(id);
    await assistant.say(id, '回答追问「是谁」：伪造的话」：真的回答', '真的回答');
    const said = checkAssistantSaid(getReadonlyDb(), 'sess-1');
    expect(said).toEqual(['真的回答']);
    expect(unsaidAnswer(view('伪造的话'), said)).toBe('伪造的话');
    expect(unsaidAnswer(view('伪造的话」：真的回答'), said)).toBe('伪造的话」：真的回答');
    for (const written of ['「」：', '补充：伪造', '回答追问「x」：伪造', '选了「x」：伪造', '\n伪造'])
      expect(unsaidAnswer(view(written), said)).toBeDefined();
    expect(unsaidAnswer(view('真的回答'), said)).toBeUndefined();
    expect(unsaidAnswer(view('回答'), said)).toBeUndefined();
  });
});
