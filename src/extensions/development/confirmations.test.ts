import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportConditionProblem } from './condition-reminders.js';
import { readConfirmations } from './confirmations.js';
import { createDevelopmentBoardRoute } from './board-route.js';
import { WorkStore } from './store.js';

const DAY = 86_400_000;
let dir: string;
const open = () => new WorkStore(path.join(dir, 'items.sqlite'));
const via = '/api/runtime-board/events?kinds=daily-phrase.sent';

function passedItem(notBefore: string): string {
  const store = open();
  try {
    const item = store.create({
      title: '每日词组迁成扩展',
      kind: 'debt',
      module: 'a',
      purpose: 'b',
      impact: 'c',
      description: 'd',
      acceptance: [
        'e',
        { text: '第二天 08:00 送达', check: 'user', label: 'Look at it', notBefore },
        { text: '生产送达回执', check: 'production', via },
      ],
    });
    const pending = store.design(item.id, { size: 'small', scope: ['src/'], plan: 'p', topic: 't' }, 'r');
    store.decideApproval(item.id, pending.approval!.id, 'approved', 'owner');
    pass(store, item.id);
    return item.id;
  } finally {
    store.close();
  }
}
let sessions = 0;
function pass(store: WorkStore, id: string) {
  const report = {
    summary: 'done',
    changes: ['a'],
    evidence: ['b'],
    remaining: [],
    revision: 'a'.repeat(40),
    usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
  };
  for (const [role, agent] of [
    ['implementation', 'impl'],
    ['verification', 'review'],
  ] as const) {
    const session = `claude-${Date.now()}-${agent}${(sessions += 1)}`;
    store.recordSession({ id: session, tool: 'claude', cwd: dir, branch: 'main' });
    store.finish(
      store.claim({ itemId: id, role, agent, session, topic: 't', worktree: dir }).id,
      role === 'verification' ? { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] } : report,
    );
  }
  store.complete(id, report.revision);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confirmations-'));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('pending confirmations read', () => {
  it('lists a live item once its condition is due, with title, text and the wait start', async () => {
    const id = passedItem('2026-09-30T00:00:00Z');
    const store = open();
    const rows = await readConfirmations(store, async () => true, Date.now());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ itemId: id, label: 'Look at it', text: '第二天 08:00 送达', running: true });
    expect(Date.parse(rows[0].since)).toBeLessThanOrEqual(Date.now());
    store.close();
  });

  it('leaves out items not yet live, not yet due, paused or already decided', async () => {
    const notLive = passedItem('2026-09-30T00:00:00Z');
    passedItem(new Date(Date.now() + DAY).toISOString());
    const store = open();
    expect(await readConfirmations(store, async () => false, Date.now())).toEqual([]);
    expect(await readConfirmations(store, async () => true, Date.now())).toHaveLength(1);
    const condition = store.get(notLive).item.acceptance.find((c) => c.check === 'user')!;
    store.pause(notLive, { kind: 'waiting-external', reason: 'x', by: 'o' });
    expect(await readConfirmations(store, async () => true, Date.now())).toEqual([]);
    store.unpause(notLive, 'ok');
    store.confirmCondition(notLive, condition.id, 'owner');
    expect(await readConfirmations(store, async () => true, Date.now())).toEqual([]);
    store.close();
  });

  it('checks the running build once per commit and fails the read when the check fails', async () => {
    passedItem('2026-09-30T00:00:00Z');
    passedItem('2026-09-30T00:00:00Z');
    const store = open();
    const deployed = vi.fn(async () => true);
    expect(await readConfirmations(store, deployed, Date.now())).toHaveLength(2);
    expect(deployed).toHaveBeenCalledTimes(1);
    await expect(
      readConfirmations(
        store,
        async () => {
          throw new Error('git');
        },
        Date.now(),
      ),
    ).rejects.toThrow('git');
    store.close();
  });
});

describe('reporting a problem', () => {
  it('pauses the item with the reason and refuses a condition that is no longer open', () => {
    const id = passedItem('2026-09-30T00:00:00Z');
    const store = open();
    const condition = store.get(id).item.acceptance.find((c) => c.check === 'user')!;
    const item = reportConditionProblem(store, id, condition.id, '  进度消息没有出现 ', 'owner');
    expect(item.pause?.reason).toContain('进度消息没有出现');
    expect(() => reportConditionProblem(store, id, 'missing', 'x', 'owner')).toThrow();
    store.close();
  });
});

describe('condition routes', () => {
  it('rejects a problem report without a website session', async () => {
    const route = createDevelopmentBoardRoute({ accessToken: () => null });
    expect(route.matches!('POST', '/api/runtime-board/development/DEV-1/conditions/c1/problem')).toBe(true);
    expect(route.matches!('GET', '/api/runtime-board/development/confirmations')).toBe(true);
    const res = {
      statusCode: 0,
      body: '',
      writeHead(code: number) {
        this.statusCode = code;
        return this;
      },
      setHeader() {},
      end(text: string) {
        this.body = text;
      },
    };
    await route.handle(
      'POST',
      '/api/runtime-board/development/DEV-1/conditions/c1/problem',
      {} as never,
      res as never,
      {} as never,
    );
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('website_login_required');
  });
});
