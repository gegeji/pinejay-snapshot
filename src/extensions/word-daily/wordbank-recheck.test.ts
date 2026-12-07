import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/db/agent-groups.js', () => ({ getAgentGroup: (id: string) => ({ id, name: id }) }));

import type { ConversationTurn } from '../wiki/conversations.js';
import { readIds, recheckEntries } from './wordbank-recheck.js';
import { createWriteQueue, readEntries } from './wordbank-store.js';

let dir: string;
let root: string;
let backupFile: string;
let modelFails: boolean;
let prompts: string[];
let bounds: { turnFrom: number; turnTo: number; until: string } | null;

function turn(dir: 'in' | 'out', seq: number, text: string, epoch = 0): ConversationTurn {
  return {
    dir,
    seq,
    messageId: `${dir}-${seq}`,
    role: dir === 'in' ? 'user' : 'assistant',
    text,
    timestamp: `2026-11-10T10:${String(dir === 'in' ? seq : seq + 30).padStart(2, '0')}:00.000Z`,
    epoch,
    senderUserId: null,
  };
}

const turns = [
  turn('in', 1, 'What does "kick the can down the road" mean here?'),
  turn('out', 1, 'Session row: about the budget.'),
  turn('in', 2, 'And who wrote this?'),
  turn('out', 2, 'Some content.'),
];

function entry(id: string, expression: string, seq: number | null) {
  return {
    id,
    created_at: '2026-11-20T00:00:00Z',
    expression,
    requested_expression: expression,
    language: 'en',
    topic: 'politics',
    topic_slug: 'politics',
    source: { title: 'Invented Weekly', author: '', publication: '', url: '', location: 'p1', date: '' },
    match: { status: 'found', type: 'exact', matched_text: expression, note: '' },
    quote: `They ${expression}.`,
    meaning: '拖延',
    explanation: '',
    simple_rewrite: '',
    tags: [],
    origin: 'backfill',
    ...(seq === null ? {} : { conversation: { sessionId: 'sess-1', epoch: 0, seq } }),
    ...(seq === null
      ? {}
      : {
          source: {
            title: 'Invented Weekly',
            author: '',
            publication: '',
            url: '',
            location: 'p1',
            date: '',
            ref: { kind: 'library', path: 'w/a.html', n: seq },
          },
        }),
  };
}

function deps() {
  return {
    models: {
      async structuredTurn(_group: string, request: { prompt: string }) {
        prompts.push(request.prompt);
        if (modelFails) throw new Error('offline');
        const items = [
          ...request.prompt.matchAll(
            /<item index="(\d+)">\n<phrase>(.*?)<\/phrase>[\s\S]*?<assistant_reply[^>]*>\n([\s\S]*?)\n<\/assistant_reply>/g,
          ),
        ];
        return {
          items: items.map(([, index, phrase, reply]) => ({
            index: Number(index),
            discussed: reply!.includes(`"${phrase}" means`),
            evidence: reply!.split('\n').find((line) => line.includes(`"${phrase}" means`)) ?? '',
            reason: reply!.includes(`"${phrase}" means`) ? '' : '没有讲',
          })),
        };
      },
    },
    root: () => root,
    queue: createWriteQueue(),
    conversation: () => turns,
    agentGroupOf: (sessionId: string) => (sessionId === 'sess-1' ? 'qa_book_x' : null),
    hostTextCopy: () => null,
    deliveredText: (_location: unknown, id: string) =>
      id === 'out-1' ? '"kick the can down the road" means to put off a problem.' : null,
    bounds: () => bounds,
    now: () => new Date('2026-11-24T12:00:00.000Z'),
  };
}

const kept = entry('e-kept', 'kick the can down the road', 1);
const notDiscussed = entry('e-no', 'budget hawk', 2);
const noPosition = entry('e-old', 'old phrase', null);
const live = entry('e-live', 'still here', 1);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wordbank-recheck-'));
  root = path.join(dir, 'wordbank');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'entries.jsonl'), `${JSON.stringify(live)}\n`);
  backupFile = path.join(dir, 'entries.backup.jsonl');
  fs.writeFileSync(backupFile, [kept, notDiscussed, noPosition, live].map((e) => JSON.stringify(e)).join('\n') + '\n');
  modelFails = false;
  prompts = [];
  bounds = null;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const ids = ['e-kept', 'e-no', 'e-old', 'e-live', 'e-gone'];

describe('rechecking removed entries', () => {
  it('reports each verdict and writes nothing without --restore', async () => {
    const out = await recheckEntries(deps(), { ids, backupFile, restore: false });
    expect(out.results.map((result) => [result.id, result.status])).toEqual([
      ['e-kept', 'discussed'],
      ['e-no', 'not-discussed'],
      ['e-old', 'no-position'],
      ['e-live', 'already-present'],
      ['e-gone', 'missing-from-backup'],
    ]);
    expect(readEntries(root).map((e) => e.id)).toEqual(['e-live']);
    expect(prompts[0]).toContain('put off a problem');
    expect(prompts[0]).not.toContain('Session row: about the budget.');
  });

  it('with --restore appends the discussed entries back unchanged and rebuilds the derived files', async () => {
    const out = await recheckEntries(deps(), { ids, backupFile, restore: true });
    expect(out).toMatchObject({ before: 1, after: 2 });
    expect(out.results[0]).toMatchObject({ id: 'e-kept', restored: true });
    const lines = fs.readFileSync(path.join(root, 'entries.jsonl'), 'utf8').trim().split('\n');
    expect(lines[1]).toBe(JSON.stringify(kept));
    expect(JSON.parse(fs.readFileSync(path.join(root, 'index.json'), 'utf8')).total_entries).toBe(2);

    const again = await recheckEntries(deps(), { ids: ['e-kept'], backupFile, restore: true });
    expect(again.results[0]!.status).toBe('already-present');
    expect(readEntries(root)).toHaveLength(2);
  });

  it('restores nothing when the check cannot run', async () => {
    modelFails = true;
    const out = await recheckEntries(deps(), { ids: ['e-kept'], backupFile, restore: true });
    expect(out.results[0]).toMatchObject({ status: 'check-unavailable' });
    expect(readEntries(root)).toHaveLength(1);
  });

  it('refuses the live file as the backup and reads ids by line or as JSON', async () => {
    await expect(
      recheckEntries(deps(), { ids: ['e-kept'], backupFile: path.join(root, 'entries.jsonl'), restore: true }),
    ).rejects.toThrow(/backup copy/);
    const lines = path.join(dir, 'ids.txt');
    fs.writeFileSync(lines, 'a\n\nb\na\n');
    expect(readIds(lines)).toEqual(['a', 'b']);
    fs.writeFileSync(lines, '["c","d"]');
    expect(readIds(lines)).toEqual(['c', 'd']);
  });

  it('reads only the turns the backfill segment covered, up to the cutoff', async () => {
    bounds = { turnFrom: 0, turnTo: 1, until: '2026-11-24T00:00:00.000Z' };
    const narrow = await recheckEntries(deps(), { ids: ['e-kept'], backupFile, restore: false });
    expect(narrow.results[0]!.status).toBe('not-discussed');
    expect(prompts[0]).not.toContain('put off a problem');
    bounds = { turnFrom: 0, turnTo: 4, until: '2026-11-10T10:10:00.000Z' };
    prompts = [];
    const early = await recheckEntries(deps(), { ids: ['e-kept'], backupFile, restore: false });
    expect(early.results[0]!.status).toBe('not-discussed');
    expect(prompts[0]).not.toContain('put off a problem');
  });

  it('does not restore a phrase the wordbank already has from the same source under another id', async () => {
    const twin = { ...kept, id: 'e-twin', expression: 'Kick the can down the road.' };
    fs.writeFileSync(path.join(root, 'entries.jsonl'), `${JSON.stringify(live)}\n${JSON.stringify(twin)}\n`);
    const out = await recheckEntries(deps(), { ids: ['e-kept'], backupFile, restore: true });
    expect(out.results[0]).toMatchObject({ status: 'already-present', restored: false });
    expect(readEntries(root).map((e) => e.id)).toEqual(['e-live', 'e-twin']);
  });

  it('refuses a link to the live file as the backup', async () => {
    const link = path.join(dir, 'link.jsonl');
    fs.symlinkSync(path.join(root, 'entries.jsonl'), link);
    await expect(recheckEntries(deps(), { ids: ['e-kept'], backupFile: link, restore: true })).rejects.toThrow(
      /backup copy/,
    );
  });
});
