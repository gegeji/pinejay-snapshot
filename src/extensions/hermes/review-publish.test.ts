import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import { closeDb } from '../../shared/db/index.js';
import { decideReviewItem, getReviewItem, listRecentReviewItems } from './review-ledger.js';
import { createReviewPublishHandler, DAILY_PUSH_CAP, type ReviewDelivery } from './review-publish.js';
import { freezeSessionDigest, writeRunBundle } from './run-state.js';
import { writeSessionDigest, type DigestThread, type SessionDigest } from './session-digest.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const NOW = new Date('2026-10-19T04:00:00.000Z');
const SUNDAY = new Date('2026-10-18T04:00:00.000Z');
const RUN_ID = '20261019-020000';

function thread(id: string, at: string, text: string): DigestThread {
  return {
    id,
    title: `title ${id}`,
    source: 'claude-code',
    firstAt: at,
    lastAt: at,
    messageCount: 4,
    messages: [{ index: 3, role: 'assistant', at, signals: ['blocked'], text }],
    lastReply: null,
  };
}

let root: string;
let sent: Array<{ messageId: string; text: string }>;
let bound: boolean;

const delivery: ReviewDelivery = {
  send(input) {
    if (!bound) return null;
    sent.push(input);
    return input.messageId;
  },
};

let idCounter = 0;
function handler(now: Date = NOW) {
  return createReviewPublishHandler({
    delivery,
    sessionDigestDir: path.join(root, 'state'),
    hermesGroupDir: path.join(root, 'group'),
    timezone: 'Asia/Shanghai',
    now: () => now,
    newId: () => `hr-test-${++idCounter}`,
    runUrl: (runId) => `https://panel.example.test/runtime/review-runs/${runId}`,
  });
}

const HERMES = {
  id: 's-hermes',
  agent_group_id: 'hermes_agent',
  messaging_group_id: null,
  thread_id: null,
};

function antipattern(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'antipattern',
    attribution: 'infrastructure',
    pattern_key: 'classifier-blocks-authorized-merge',
    title: '已授权的合并仍被分类器拦截',
    body: '三个会话里，用户授权合并后 Agent 仍被拦下。',
    suggestion: '把授权登记为结构化记录，让分类器能核对。',
    evidence: [
      { thread_id: 't1', index: 3, quote: '被自动审批拦着' },
      { thread_id: 't2', index: 3, quote: '被自动审批拦着' },
      { thread_id: 't3', index: 3, quote: '被自动审批拦着' },
    ],
    ...overrides,
  };
}

let actionCounter = 0;
async function publish(items: unknown[], now: Date = NOW, messageId = `action-${++actionCounter}`) {
  await handler(now)({ run_id: RUN_ID, items }, HERMES, { messageId });
}

beforeEach(() => {
  idCounter = 0;
  actionCounter = 0;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-publish-'));
  sent = [];
  bound = true;
  initMigratedTestDb();
  const digest: SessionDigest = {
    generatedAt: NOW.toISOString(),
    windowStart: '2026-10-12T04:00:00.000Z',
    omittedThreads: 0,
    errors: [],
    threads: [
      thread('t1', '2026-10-15T02:00:00.000Z', '合并这一步被自动审批拦着，需要你来执行。'),
      thread('t2', '2026-10-16T02:00:00.000Z', 'PR 合并又被自动审批拦着。'),
      thread('t3', '2026-10-16T05:00:00.000Z', '还是被自动审批拦着，没法合并。'),
    ],
  };
  writeSessionDigest(path.join(root, 'state'), digest);
  freezeSessionDigest(path.join(root, 'state'), RUN_ID, digest);
  writeRunBundle(path.join(root, 'state'), RUN_ID, '去年这周：你第一次去了鼓浪屿。');
});

afterEach(() => {
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('hermes_review_publish', () => {
  it('sends a checked cross-session finding to the review channel and records it', async () => {
    await publish([antipattern()]);

    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('回顾｜反模式（基础设施）');
    expect(sent[0].text).toContain('建议：把授权登记为结构化记录');
    expect(sent[0].text).toContain('10-15 claude-code《title t1》：「被自动审批拦着」');
    const [item] = listRecentReviewItems('2026-01-01');
    expect(item).toMatchObject({ status: 'reported', kind: 'antipattern', regression: false });
    expect(item.messageId).toBe(sent[0].messageId);
  });

  it('records the run id on each item and links the pushed message to the run page', async () => {
    await publish([antipattern()]);
    expect(sent[0].text).toContain(`查看依据：https://panel.example.test/runtime/review-runs/${RUN_ID}`);
    expect(listRecentReviewItems('2026-01-01')[0].runId).toBe(RUN_ID);
  });

  it('still checks bundle quotes of a run prepared before the bundle moved out of the group folder', async () => {
    const legacyRun = '20261018-020000';
    const runDir = path.join(root, 'group', 'runs', legacyRun);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'weekly-bundle.md'), '去年这周：你第一次去了厦门。');
    await handler(SUNDAY)(
      {
        run_id: legacyRun,
        items: [
          {
            kind: 'lookback',
            pattern_key: 'xiamen-last-year',
            title: '去年这周',
            body: '去年这周你第一次去了厦门。',
            evidence: [{ quote: '第一次去了厦门' }],
          },
        ],
      },
      HERMES,
      { messageId: 'legacy-action' },
    );
    expect(sent).toHaveLength(1);
  });

  it('refuses a quote that is not in the cited message, without sending', async () => {
    const item = antipattern();
    item.evidence[0] = { thread_id: 't1', index: 3, quote: '分类器认为是伪造授权' };
    await publish([item]);

    expect(sent).toEqual([]);
    expect(listRecentReviewItems('2026-01-01')[0]).toMatchObject({
      status: 'rejected',
      reason: 'quote not found in t1#3',
    });
  });

  it('refuses a finding that spans fewer threads or dates than its kind requires', async () => {
    await publish([
      antipattern({
        evidence: [
          { thread_id: 't2', index: 3, quote: '自动审批拦着' },
          { thread_id: 't3', index: 3, quote: '自动审批拦着' },
        ],
      }),
    ]);
    expect(sent).toEqual([]);
    expect(listRecentReviewItems('2026-01-01')[0].reason).toBe(
      'antipattern needs session evidence from 3 threads on 2 dates; got 2 threads on 1 dates',
    );
  });

  it('refuses the action from any group other than hermes_agent as a permanent delivery error', async () => {
    const error = await handler()(
      { run_id: RUN_ID, items: [antipattern()] },
      { ...HERMES, agent_group_id: 'soul_agent' },
      { messageId: 'm' },
    ).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(PermanentDeliveryError);
    expect(error).toMatchObject({ reason: 'hermes-review-caller-unauthorized', errorClass: 'AuthorizationError' });
    expect(sent).toEqual([]);
    expect(listRecentReviewItems('2026-01-01')).toEqual([]);
  });

  it('refuses a pattern already pushed, but sends a fixed pattern again as a regression', async () => {
    await publish([antipattern()]);
    await publish([antipattern()]);
    expect(sent).toHaveLength(1);
    expect(listRecentReviewItems('2026-01-01')[0].status).toBe('rejected');

    const reported = listRecentReviewItems('2026-01-01').find((i) => i.status === 'reported')!;
    decideReviewItem(reported.id, 'fixed', 'telegram:1', NOW);
    await publish([antipattern()]);
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toContain('修复后再次出现：');
    expect(getReviewItem(sent[1].messageId.replace('hermes-review:', ''))?.regression).toBe(true);
  });

  it('accepts look-back material only in the Sunday run, checked against the run bundle', async () => {
    const lookback = {
      kind: 'lookback',
      pattern_key: 'gulangyu-last-year',
      title: '去年这周',
      body: '去年这周你第一次去了鼓浪屿。',
      evidence: [{ quote: '第一次去了鼓浪屿' }],
    };
    await publish([lookback]);
    expect(sent).toEqual([]);
    expect(listRecentReviewItems('2026-01-01')[0].reason).toBe('lookback items are accepted only in the Sunday run');

    await publish([{ ...lookback, pattern_key: 'gulangyu-last-year-2' }], SUNDAY);
    expect(sent).toHaveLength(1);
  });

  it('checks quotes against the digest frozen for the run, not the live cache', async () => {
    writeSessionDigest(path.join(root, 'state'), {
      generatedAt: NOW.toISOString(),
      windowStart: '2026-10-12T04:00:00.000Z',
      omittedThreads: 0,
      errors: [],
      threads: [],
    });
    await publish([antipattern()]);
    expect(sent).toHaveLength(1);
  });

  it('settles each item once when the delivery of the same action is retried', async () => {
    const items = [antipattern(), antipattern({ pattern_key: 'second-pattern' })];
    await publish(items, NOW, 'action-retried');
    await publish(items, NOW, 'action-retried');
    expect(sent).toHaveLength(2);
    const rows = listRecentReviewItems('2026-01-01');
    expect(rows.map((i) => i.status)).toEqual(['reported', 'reported']);
    expect(rows.map((i) => i.runId)).toEqual([RUN_ID, RUN_ID]);
  });

  it('keeps a passing item as undelivered when the review channel is not bound', async () => {
    bound = false;
    await publish([antipattern()]);
    expect(listRecentReviewItems('2026-01-01')[0]).toMatchObject({
      status: 'undelivered',
      reason: 'soul channel is not bound',
    });
  });

  it('holds back items beyond the daily cap', async () => {
    const items = Array.from({ length: DAILY_PUSH_CAP + 1 }, (_, i) => antipattern({ pattern_key: `pattern-${i}` }));
    await publish(items);
    expect(sent).toHaveLength(DAILY_PUSH_CAP);
    expect(listRecentReviewItems('2026-01-01')[0].reason).toBe(`daily push cap of ${DAILY_PUSH_CAP} reached`);
  });
});
