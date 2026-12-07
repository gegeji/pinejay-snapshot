import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getReadonlyDb } from '../db/connection.js';
import { applyReadOp } from '../db/dispatch.js';
import { previewDraftVersion } from '../db/draft-versions.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from '../db/test-support.js';
import { commitDraftVersion } from '../db/writes-drafts.js';
import { requestDraftReply } from './reply.js';

const tasks = vi.hoisted(() => [] as Array<{ group: string; request: Record<string, any> }>);

vi.mock('../bootstrap.js', () => ({
  resolveChronicleRouting: () => ({ sessionId: 's', platformId: 'p', channelType: 'telegram', threadId: 't' }),
}));
vi.mock('../host.js', () => ({
  chronicleHost: () => ({
    agent: {
      runTask: (group: string, request: Record<string, any>) => {
        tasks.push({ group, request });
        return { sessionId: 's', taskId: request.id, created: true };
      },
    },
  }),
}));

const KEY = 'purewriter:a1';
const V1 = '今天和朋友去爬山。\n\n山顶风很大。';
let dir: string;

function commit(text: string, baseVersion: number, kind?: 'typo' | 'addition') {
  const preview = previewDraftVersion(getReadonlyDb(), KEY, text);
  const classifications = Object.fromEntries(preview.changes.map((c) => [c.key, kind ?? c.defaultKind]));
  commitDraftVersion({ documentKey: KEY, rawText: text, baseVersion, title: '爬山', classifications }, 'user');
}

beforeEach(() => {
  tasks.length = 0;
  dir = setupChronicleTestDb('draft-reply-').testDir;
});
afterEach(() => teardownChronicleTestDb(dir));

function runPromptReads(prompt: string) {
  return [...prompt.matchAll(/chronicle_query\(op="([^"]+)", argv=(\[.*?\])\)/g)].map(([, op, argv]) =>
    applyReadOp({ op: op!, argv: JSON.parse(argv!) as string[] }),
  );
}

describe('the reply to a submitted draft', () => {
  it('asks the chat agent to read a first version in full and answer in the chat', () => {
    commit(V1, 0);
    requestDraftReply(KEY, 0);
    expect(tasks).toHaveLength(1);
    const [{ group, request }] = tasks;
    expect(group).toBe('chronicle_agent');
    expect(request.session).toEqual({ kind: 'session', sessionId: 's' });
    expect(request.route).toEqual({ channelType: 'telegram', platformId: 'p', threadId: 't' });
    expect(request.suppressResultText).toBeUndefined();
    expect(request.prompt).toContain('《爬山》');
    const fragmentId = (
      getReadonlyDb().prepare('SELECT fragment_id FROM draft_versions').get() as { fragment_id: number }
    ).fragment_id;
    expect(request.prompt).toContain(`chronicle_query(op="view-fragment", argv=["{\\"fragment_id\\":${fragmentId}}"])`);
    const reads = runPromptReads(request.prompt);
    expect(reads.map((r) => r.ok)).toEqual([true]);
  });

  it('points a later version at its changes', () => {
    commit(V1, 0);
    commit(`${V1}\n\n下山时下起了雨。`, 1, 'addition');
    tasks.length = 0;
    requestDraftReply(KEY, 1);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.request.prompt).toContain('第 2 版');
    expect(tasks[0]!.request.prompt).toContain('view-draft-changes');
    expect(runPromptReads(tasks[0]!.request.prompt).map((r) => r.ok)).toEqual([true, true]);
  });

  it('stays quiet for a version that only fixes typos', () => {
    commit(V1, 0);
    commit(V1.replace('朋友', '朋有'), 1, 'typo');
    tasks.length = 0;
    requestDraftReply(KEY, 1);
    expect(tasks).toEqual([]);
  });

  it('stays quiet when the submission added no version', () => {
    commit(V1, 0);
    tasks.length = 0;
    requestDraftReply(KEY, 1);
    expect(tasks).toEqual([]);
  });
});
