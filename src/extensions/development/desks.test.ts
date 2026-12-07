import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { WorkStore } from './store.js';
import { DESK_PRESENT_MS, EVENTS_KEPT, localMachineName } from './desks.js';
import type { ExecutionReport, NewWorkItem } from './types.js';

const sha = 'a'.repeat(40);
const input: NewWorkItem = {
  title: '消息保存失败重试',
  kind: 'bug',
  module: '消息接收',
  purpose: '接收并保存用户消息',
  impact: '保存失败会漏掉消息',
  description: '在已确认数据库错误下重试',
  acceptance: ['故障注入后消息只处理一次'],
};
const report: ExecutionReport = {
  summary: '增加限定错误的重试',
  changes: ['接收流程增加重试'],
  evidence: ['故障注入通过'],
  remaining: [],
  revision: sha,
  usage: { inputTokens: 100, cachedTokens: null, outputTokens: 20 },
};
let directory: string;
let file: string;
let store: WorkStore;
const issued = new Map<string, string>();
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'development-desks-'));
  file = path.join(directory, 'items.sqlite');
  store = new WorkStore(file);
  issued.clear();
});
afterEach(() => {
  vi.useRealTimers();
  store.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

function ready() {
  const item = store.create(input);
  const pending = store.design(
    item.id,
    { size: 'small', brief: 'retry', scope: ['src/'], plan: 'retry failed saves', topic: 'fix-message' },
    'request review',
  );
  store.decideApproval(item.id, pending.approval!.id, 'approved', 'owner');
  return item;
}
function session(agent: string): string {
  let id = issued.get(agent);
  if (!id) {
    id = `claude-1789500000000-s${issued.size}`;
    issued.set(agent, id);
    store.recordSession({ id, tool: 'claude', cwd: directory, branch: 'main' });
  }
  return id;
}
function claim(id: string, role: 'implementation' | 'verification', agent: string, machine?: string) {
  return store.claim({
    itemId: id,
    role,
    agent,
    session: session(agent),
    topic: 'fix-message',
    worktree: directory,
    ...(machine ? { machine } : {}),
  });
}

describe('desks', () => {
  it('adds a desk on a machine’s first report and keeps one desk per machine after that', () => {
    const [first] = store.checkIn({ machine: 'host-a' });
    expect(first).toMatchObject({ name: 'host-a', machine: 'host-a', agent: null, order: 1 });
    const again = store.checkIn({ machine: 'host-a' });
    expect(again).toHaveLength(1);
    expect(store.checkIn({ machine: 'public' }).map((desk) => desk.order)).toEqual([1, 2]);
    expect(() => store.checkIn({ machine: 'bad host;rm' })).toThrow('machine must be a host name');
  });

  it('gives an implementation the machine’s free desk, then a new desk to a second agent there', () => {
    store.checkIn({ machine: 'host-a' });
    const first = claim(ready().id, 'implementation', 'codex', 'host-a');
    const second = claim(ready().id, 'implementation', 'claude', 'host-a');
    const desks = store.desks();
    expect(desks).toHaveLength(2);
    expect(desks.find((desk) => desk.id === first.desk)).toMatchObject({ name: 'host-a', agent: 'codex' });
    expect(desks.find((desk) => desk.id === second.desk)).toMatchObject({ name: 'host-a claude', agent: 'claude' });
    expect(first.machine).toBe('host-a');
  });

  it('seats verification at the review desk without taking or creating a desk', () => {
    const item = ready();
    store.finish(claim(item.id, 'implementation', 'codex', 'host-a').id, report);
    const review = claim(item.id, 'verification', 'verifier', 'mac');
    expect(review.desk).toBeUndefined();
    expect(store.desks().map((desk) => desk.agent)).toEqual(['codex']);
    expect(store.office().review).toEqual([
      expect.objectContaining({ itemId: item.id, title: input.title, agent: 'verifier' }),
    ]);
  });

  it('shows working while an implementation runs, present within ten minutes of a report, away after', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00Z'));
    store.checkIn({ machine: 'public' });
    const item = ready();
    claim(item.id, 'implementation', 'codex', 'host-a');
    const states = () => Object.fromEntries(store.office().desks.map((desk) => [desk.name, desk.state]));
    expect(states()).toEqual({ public: 'present', 'host-a codex': 'working' });
    expect(store.office().desks[1].work).toEqual([
      expect.objectContaining({ itemId: item.id, title: input.title, agent: 'codex' }),
    ]);
    vi.setSystemTime(Date.parse('2026-11-28T10:00:00Z') + DESK_PRESENT_MS + 1000);
    expect(states()).toEqual({ public: 'away', 'host-a codex': 'working' });
  });

  it('renames, reorders, hides and merges desks, and a merged desk’s work shows at the desk it joined', () => {
    store.checkIn({ machine: 'mac' });
    const [mac] = store.desks();
    const run = claim(ready().id, 'implementation', 'codex', 'mac-mini');
    store.updateDesk(mac.id, { name: 'Mac', order: 5 });
    store.updateDesk(run.desk!, { mergeInto: mac.id });
    const office = store.office();
    expect(office.desks).toHaveLength(1);
    expect(office.desks[0]).toMatchObject({ name: 'Mac', order: 5, state: 'working' });
    expect(office.desks[0].members.map((member) => member.machine)).toEqual(['mac', 'mac-mini']);
    expect(() => store.updateDesk(mac.id, { mergeInto: run.desk! })).toThrow('itself merged');
    store.updateDesk(run.desk!, { mergeInto: null, hidden: true });
    expect(store.office().desks.map((desk) => [desk.name, desk.hidden ?? false])).toEqual([
      ['mac-mini codex', true],
      ['Mac', false],
    ]);
    expect(() => store.updateDesk(mac.id, { name: ' ' })).toThrow('name must be');
    expect(() => store.updateDesk(mac.id, { colour: 'red' } as never)).toThrow('A desk change');
    expect(() => store.updateDesk('desk-00000000', { name: 'x' })).toThrow('Unknown desk');
  });

  it('turns any host name into a desk machine name', () => {
    expect(localMachineName('Some-MacBook-Pro.local')).toBe('Some-MacBook-Pro');
    expect(localMachineName('_odd host')).toBe('odd-host');
    expect(localMachineName('...')).toBe('unknown-host');
  });
});

describe('stage events', () => {
  it('records registration, start, submission, a sent-back verification and integration in order', () => {
    const item = ready();
    store.finish(claim(item.id, 'implementation', 'codex', 'host-a').id, report);
    store.finish(claim(item.id, 'verification', 'verifier', 'mac').id, {
      ...report,
      verdict: 'fail',
      remaining: ['duplicate reply'],
    });
    const kinds = store.events().map((event) => [event.kind, event.from ?? null, event.to ?? null]);
    expect(kinds[0]).toEqual(['status', null, 'proposed']);
    const names = kinds.map(([kind]) => kind);
    expect(names).toContain('desk-added');
    expect(names.indexOf('started')).toBeLessThan(names.indexOf('submitted'));
    expect(names.indexOf('submitted')).toBeLessThan(names.indexOf('sent-back'));
    const started = store.events().find((event) => event.kind === 'started')!;
    expect(started).toMatchObject({ itemId: item.id, title: input.title, role: 'implementation', agent: 'codex' });
    expect(started.desk).toMatch(/^desk-/);
    const last = store.events().at(-1)!.seq;
    expect(store.events(last)).toEqual([]);
  });

  it('records integration once, when the verified commit first counts as integrated', () => {
    const item = ready();
    store.finish(claim(item.id, 'implementation', 'codex', 'host-a').id, report);
    store.finish(claim(item.id, 'verification', 'verifier', 'mac').id, {
      ...report,
      verdict: 'pass',
      acceptanceEvidence: ['故障注入输出显示消息只处理一次'],
    });
    expect(store.events().some((event) => event.kind === 'verified')).toBe(true);
    store.complete(item.id, sha);
    const integrated = store.events().filter((event) => event.kind === 'integrated');
    expect(integrated).toEqual([expect.objectContaining({ itemId: item.id, title: input.title })]);
  });

  it('keeps only the most recent events', () => {
    for (let index = 0; index < EVENTS_KEPT + 5; index += 1) store.checkIn({ machine: `host-${index}` });
    const db = new Database(file, { readonly: true });
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM work_events').get() as { count: number };
    db.close();
    expect(count).toBe(EVENTS_KEPT);
    expect(() => store.events(-1)).toThrow('after must be');
  });
});

describe('desk tables on an existing store', () => {
  it('backs up a store that already holds items before adding the tables, and older readers still open it', () => {
    store.create(input);
    store.close();
    const db = new Database(file);
    db.exec('DROP TABLE work_desks; DROP TABLE work_events');
    db.prepare("DELETE FROM work_metadata WHERE key='desk-tables'").run();
    db.close();
    store = new WorkStore(file);
    const db2 = new Database(file, { readonly: true });
    const recorded = JSON.parse(
      (db2.prepare("SELECT value FROM work_metadata WHERE key='desk-tables'").get() as { value: string }).value,
    ) as { backupPath: string };
    const backup = new Database(recorded.backupPath, { readonly: true });
    expect((backup.prepare('SELECT COUNT(*) AS count FROM work_items').get() as { count: number }).count).toBe(1);
    backup.close();
    db2.close();
    expect(store.list()).toHaveLength(1);
  });

  it('seats every running job at the desk of its machine, with its kind, and names the host machine', () => {
    store.checkIn({ machine: 'host-a' });
    store.checkIn({ machine: 'mac' });
    const first = ready();
    const second = ready();
    claim(first.id, 'implementation', 'codex', 'host-a');
    claim(second.id, 'implementation', 'claude', 'host-a');
    const third = ready();
    store.finish(claim(third.id, 'implementation', 'codex', 'host-a').id, report);
    claim(third.id, 'verification', 'verifier', 'mac');
    const office = store.office();
    expect(office.desks.map((desk) => desk.machine)).toEqual(['host-a', 'mac']);
    expect(office.desks[0].work.map((work) => [work.itemId, work.role])).toEqual([
      [first.id, 'implementation'],
      [second.id, 'implementation'],
    ]);
    expect(office.desks[1].work.map((work) => [work.itemId, work.role])).toEqual([[third.id, 'verification']]);
    expect(office.desks[0].seats).toHaveLength(2);
    expect(typeof office.host).toBe('string');
    expect(
      store
        .events()
        .filter((event) => event.kind === 'started')
        .at(-1),
    ).toMatchObject({ machine: 'mac' });
  });

  it('keeps a merged-away machine’s verification and every merged member reachable from the machine desk', () => {
    store.checkIn({ machine: 'host-a' });
    store.checkIn({ machine: 'mac-mini' });
    const [hostA, mini] = store.desks();
    store.updateDesk(mini.id, { mergeInto: hostA.id });
    const item = ready();
    store.finish(claim(item.id, 'implementation', 'codex', 'host-a').id, report);
    claim(item.id, 'verification', 'verifier', 'mac-mini');
    const second = claim(ready().id, 'implementation', 'claude', 'host-a');
    store.updateDesk(second.desk!, { mergeInto: null });
    const extra = claim(ready().id, 'implementation', 'gemini', 'host-a');
    store.updateDesk(extra.desk!, { mergeInto: second.desk! });
    const office = store.office();
    expect(office.desks).toHaveLength(1);
    expect(office.desks[0].work.map((work) => work.role)).toContain('verification');
    expect(office.desks[0].members.map((member) => member.id)).toEqual(expect.arrayContaining([mini.id, extra.desk!]));
  });

  it('keeps a verification at its own machine desk while that machine still has one, whatever the desk order', () => {
    store.checkIn({ machine: 'host-a' });
    store.checkIn({ machine: 'mac-mini' });
    const [hostA] = store.desks();
    const taken = claim(ready().id, 'implementation', 'codex', 'mac-mini');
    const own = claim(ready().id, 'implementation', 'claude', 'mac-mini');
    store.updateDesk(taken.desk!, { mergeInto: hostA.id });
    const item = ready();
    store.finish(claim(item.id, 'implementation', 'codex', 'host-a').id, report);
    claim(item.id, 'verification', 'verifier', 'mac-mini');
    const deskOf = () =>
      store.office().desks.find((desk) => desk.work.some((work) => work.role === 'verification'))?.id;
    expect(deskOf()).toBe(own.desk);
    store.updateDesk(own.desk!, { order: 999 });
    expect(deskOf()).toBe(own.desk);
    store.updateDesk(own.desk!, { mergeInto: hostA.id });
    expect(deskOf()).toBe(hostA.id);
  });

  it('reads no desks and no events from a store opened read-only before the tables exist', () => {
    store.close();
    const db = new Database(file);
    db.exec('DROP TABLE work_desks; DROP TABLE work_events');
    db.close();
    store = new WorkStore(file, { readonly: true });
    expect(store.office()).toMatchObject({ desks: [], review: [], lastEvent: 0 });
    expect(store.events()).toEqual([]);
  });
});
