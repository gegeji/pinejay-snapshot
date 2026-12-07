import type Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { nmemSettings } from '../nmem/host-context.js';
import { resetNmemBinCache } from '../nmem/nmem-cli.js';
import { citeUnsourced } from './citations.js';
import { openWikiDb } from './db.js';
import { nmemWikiMemoryCli } from './memory-cli.js';
import { addQuestion, createPage, insertCitation, readPage, writeSection, type WriteBasis } from './store.js';
import {
  createMemoryWriteback,
  pageMemoryId,
  pageMemoryIds,
  pageMemoryLabel,
  renderPageMarkdown,
  WIKI_MEMORY_LABEL,
  WikiMemoryCliError,
  WRITEBACK_QUIET_MS,
  writebackSettingsFrom,
  type WikiMemoryCli,
  WRITEBACK_ENTITY_SCAN_MS,
} from './writeback.js';

const T0 = new Date('2026-11-19T12:00:00.000Z');
const BASIS: WriteBasis = {
  kind: 'agreed',
  agentGroupId: 'soul_agent',
  sessionId: 'sess-soul',
  messageId: 'in-1',
  text: '好，记吧',
  at: '2026-11-19T11:00:00.000Z',
};
const at = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;

const REJECTED = 'Error: /memories returned 422: content must be 1..=32768 chars';

class FakeCli implements WikiMemoryCli {
  memories = new Map<string, { title: string; content: string; labels: string[] }>();
  calls: string[] = [];
  failNext = 0;
  rejectNext = 0;
  isAvailable = true;
  available() {
    return this.isAvailable;
  }
  async show(memoryId: string) {
    this.calls.push(`show ${memoryId}`);
    const memory = this.memories.get(memoryId);
    return memory ? { labels: [...memory.labels] } : null;
  }
  async upsert(input: { memoryId: string; title: string; content: string; labels: string[] }) {
    this.calls.push(`upsert ${input.memoryId}`);
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new WikiMemoryCliError('Error: /memories returned 503: unavailable');
    }
    if (this.rejectNext > 0 || [...input.content].length > 32768 || input.content.length === 0) {
      this.rejectNext = Math.max(0, this.rejectNext - 1);
      throw new WikiMemoryCliError(REJECTED);
    }
    this.memories.set(input.memoryId, { title: input.title, content: input.content, labels: input.labels });
  }
  async remove(memoryId: string) {
    this.calls.push(`remove ${memoryId}`);
    this.memories.delete(memoryId);
  }
}

let db: Database.Database;
let cli: FakeCli;
let events: RecordRuntimeEventInput[];
let switchValue: string | undefined;
let pageId: string;
let leadId: string;

function writeback() {
  return createMemoryWriteback({
    db: () => db,
    settings: writebackSettingsFrom({ get: () => switchValue }),
    cli,
    recordEvent: (input) => events.push(input),
  });
}

function rewriteLead(text: string | string[][], now: Date) {
  const version = readPage(db, pageId)!.sections.find((section) => section.id === leadId)!.version;
  const note = citeUnsourced(db, { pageId, note: '一般知识', basis: BASIS, createdBy: 'soul_agent' }, now);
  const paragraphs = typeof text === 'string' ? [[text]] : text;
  writeSection(
    db,
    {
      pageId,
      sectionId: leadId,
      baseVersion: version,
      heading: null,
      paragraphs: paragraphs.map((sentences) =>
        sentences.map((sentence) => ({ text: sentence, citations: [note.citationId] })),
      ),
      summary: '改写导语',
      basis: BASIS,
    },
    now,
  );
}

beforeEach(() => {
  db = openWikiDb(':memory:');
  cli = new FakeCli();
  events = [];
  switchValue = undefined;
  pageId = createPage(db, { title: '间隔重复', subtitle: 'Spaced repetition', basis: BASIS }, T0).pageId;
  const library = insertCitation(
    db,
    {
      pageId,
      kind: 'library',
      title: '《学习之道》第三章',
      locator: { path: 'epub/learning/ch3.html', n: 4 },
      quoted: '间隔复习组一个月后的保持率高于集中复习组。',
      createdBy: 'soul_agent',
      basis: BASIS,
    },
    T0,
  );
  const talk = insertCitation(
    db,
    {
      pageId,
      kind: 'conversation',
      title: '读书话题 2026-11-18',
      locator: { sessionId: 'sess-a', turns: ['in-3', 'out-3'] },
      quoted: JSON.stringify([
        { role: 'user', text: '为什么隔开复习更好？', timestamp: '2026-11-18T09:00:00.000Z' },
        { role: 'assistant', text: '因为每次提取都更费力。', timestamp: '2026-11-18T09:00:05.000Z' },
      ]),
      createdBy: 'soul_agent',
      basis: BASIS,
    },
    T0,
  );
  leadId = writeSection(
    db,
    {
      pageId,
      baseVersion: 1,
      heading: null,
      paragraphs: [[{ text: '分开几次复习比集中一次记得久。', citations: [library.citationId, talk.citationId] }]],
      summary: '导语',
      basis: BASIS,
    },
    T0,
  ).sectionId;
  addQuestion(
    db,
    {
      pageId,
      askedOn: '2026-11-18',
      question: '间隔多久最好？',
      answered: false,
      citations: [talk.citationId],
      basis: BASIS,
    },
    T0,
  );
});

afterEach(() => db.close());

describe('rendering a page for the memory store', () => {
  it('has the title, the text with its numbers, the questions and each source with its quoted original', () => {
    const rendered = renderPageMarkdown(db, pageId)!;
    expect(rendered.title).toBe('间隔重复（Spaced repetition）');
    expect(rendered.markdown).toContain('# 间隔重复（Spaced repetition）');
    expect(rendered.markdown).toContain(`页面编号 ${pageId}`);
    expect(rendered.markdown).toContain('分开几次复习比集中一次记得久。[1][2]');
    expect(rendered.markdown).toContain('## 讨论中提出的问题');
    expect(rendered.markdown).toContain('- 2026-11-18：间隔多久最好？ 当时没有答出。[2]');
    expect(rendered.markdown).toContain('[1] 《学习之道》第三章\n\n> 间隔复习组一个月后的保持率高于集中复习组。');
    expect(rendered.markdown).toContain('> 用户（2026-11-18）：为什么隔开复习更好？');
    expect(rendered.markdown).toContain('> 助手（2026-11-18）：因为每次提取都更费力。');
  });
});

describe('writing pages back to the memory store', () => {
  it('waits until the page has not changed for five minutes', async () => {
    await writeback().tick(at(WRITEBACK_QUIET_MS - MIN));
    expect(cli.calls).toEqual([]);

    await writeback().tick(at(WRITEBACK_QUIET_MS));
    const memory = cli.memories.get(pageMemoryId(pageId))!;
    expect(memory.labels).toEqual([WIKI_MEMORY_LABEL, pageMemoryLabel(pageId)]);
    expect(memory.content).toContain('分开几次复习比集中一次记得久。');
    expect(events.map((event) => event.detail.kind)).toEqual(['wiki.memory-written']);

    cli.calls = [];
    await writeback().tick(at(WRITEBACK_QUIET_MS + 10 * MIN));
    expect(cli.calls).toEqual([]);
  });

  it('keeps one memory per page holding the latest version after several changes', async () => {
    const run = writeback();
    await run.tick(at(WRITEBACK_QUIET_MS));
    rewriteLead('第二版导语。', at(10 * MIN));
    rewriteLead('第三版导语。', at(12 * MIN));
    await run.tick(at(16 * MIN));
    expect(cli.memories.get(pageMemoryId(pageId))!.content).not.toContain('第三版导语');

    await run.tick(at(17 * MIN));
    expect(cli.memories.size).toBe(1);
    const memory = cli.memories.get(pageMemoryId(pageId))!;
    expect(memory.content).toContain('第三版导语。');
    expect(memory.content).not.toContain('第二版导语');
    expect(memory.content).toContain(`第 ${readPage(db, pageId)!.version} 版`);
  });

  it('reads the memory back first and leaves one without the page labels alone', async () => {
    cli.memories.set(pageMemoryId(pageId), {
      title: '别的',
      content: '别的记忆',
      labels: ['百科页', 'wiki-page:pg_other'],
    });
    await writeback().tick(at(WRITEBACK_QUIET_MS));
    expect(cli.calls).toEqual([`show ${pageMemoryId(pageId)}`]);
    expect(cli.memories.get(pageMemoryId(pageId))!.content).toBe('别的记忆');
    expect(events.at(-1)!.detail).toMatchObject({
      kind: 'wiki.memory-writeback-failed',
      pageId,
      operation: 'write',
      reason: 'label-mismatch',
    });
  });

  it('deletes the memory of a deleted page, after checking its labels', async () => {
    const run = writeback();
    await run.tick(at(WRITEBACK_QUIET_MS));
    db.prepare(`UPDATE pages SET status = 'deleted' WHERE id = ?`).run(pageId);
    await run.tick(at(WRITEBACK_QUIET_MS + MIN));
    expect(cli.memories.size).toBe(0);
    expect(cli.calls.slice(-2)).toEqual([`show ${pageMemoryId(pageId)}`, `remove ${pageMemoryId(pageId)}`]);
    expect(events.at(-1)!.detail).toMatchObject({ kind: 'wiki.memory-written', operation: 'remove' });

    cli.calls = [];
    await run.tick(at(WRITEBACK_QUIET_MS + 2 * MIN));
    expect(cli.calls).toEqual([]);
  });

  it('does not delete the memory of a deleted page when its labels no longer match', async () => {
    const run = writeback();
    await run.tick(at(WRITEBACK_QUIET_MS));
    cli.memories.get(pageMemoryId(pageId))!.labels = ['别的标签'];
    db.prepare(`UPDATE pages SET status = 'deleted' WHERE id = ?`).run(pageId);
    await run.tick(at(WRITEBACK_QUIET_MS + MIN));
    expect(cli.memories.size).toBe(1);
    expect(cli.calls).not.toContain(`remove ${pageMemoryId(pageId)}`);
    expect(events.at(-1)!.detail).toMatchObject({ operation: 'remove', reason: 'label-mismatch' });
  });

  it('records a failure as an event, leaves the page alone and tries again later', async () => {
    const run = writeback();
    cli.failNext = 1;
    await run.tick(at(WRITEBACK_QUIET_MS));
    expect(events.at(-1)).toMatchObject({
      severity: 'warn',
      detail: { kind: 'wiki.memory-writeback-failed', pageId, operation: 'write', reason: 'cli-failed', failures: 1 },
    });
    expect(cli.memories.size).toBe(0);

    rewriteLead('失败后照常改。', at(WRITEBACK_QUIET_MS));
    expect(readPage(db, pageId)!.sections[0]!.paragraphs[0]!.segments[0]).toEqual({ text: '失败后照常改。' });

    cli.calls = [];
    await run.tick(at(WRITEBACK_QUIET_MS + 30_000));
    expect(cli.calls).toEqual([]);

    await run.tick(at(2 * WRITEBACK_QUIET_MS + MIN));
    expect(cli.memories.get(pageMemoryId(pageId))!.content).toContain('失败后照常改。');
    expect(events.at(-1)!.detail).toMatchObject({ kind: 'wiki.memory-written' });
  });

  it('writes nothing while the switch is off, nor without a memory server', async () => {
    for (const value of ['off', 'false', '0']) {
      switchValue = value;
      await writeback().tick(at(WRITEBACK_QUIET_MS));
    }
    switchValue = undefined;
    cli.isAvailable = false;
    await writeback().tick(at(WRITEBACK_QUIET_MS));
    expect(cli.calls).toEqual([]);

    cli.isAvailable = true;
    await writeback().tick(at(WRITEBACK_QUIET_MS));
    db.prepare(`UPDATE pages SET status = 'deleted' WHERE id = ?`).run(pageId);
    switchValue = 'off';
    cli.calls = [];
    await writeback().tick(at(WRITEBACK_QUIET_MS + MIN));
    expect(cli.calls).toEqual([]);
    expect(cli.memories.size).toBe(1);
  });
});

function longLead(mark: string): string[][] {
  return Array.from({ length: 12 }, (_, p) =>
    Array.from({ length: 2 }, (_, s) => `${mark}${p}-${s}：${'长'.repeat(1790)}。`),
  );
}

function pageMemories() {
  return [...cli.memories.entries()].filter(([, memory]) => memory.labels.includes(pageMemoryLabel(pageId)));
}

describe('pages longer than one memory holds', () => {
  it('splits the page into parts under fixed ids, each within the limit and naming its page and part', async () => {
    rewriteLead(longLead('段'), T0);
    expect(renderPageMarkdown(db, pageId)!.markdown.length).toBeGreaterThan(32768);
    await writeback().tick(at(WRITEBACK_QUIET_MS));

    expect(events.map((event) => event.detail.kind)).toEqual(['wiki.memory-written']);
    const ids = pageMemoryIds(pageId, 2);
    expect(ids[0]).toBe(pageMemoryId(pageId));
    expect(
      pageMemories()
        .map(([id]) => id)
        .sort(),
    ).toEqual([...ids].sort());
    for (const [index, id] of ids.entries()) {
      const memory = cli.memories.get(id)!;
      expect(memory.content.length).toBeLessThanOrEqual(32768);
      expect(memory.labels).toEqual([WIKI_MEMORY_LABEL, pageMemoryLabel(pageId)]);
      expect(memory.title).toBe(`间隔重复（Spaced repetition）（第 ${index + 1}/2 部分）`);
      expect(memory.content).toContain(`页面编号 ${pageId}`);
    }
    const whole = ids.map((id) => cli.memories.get(id)!.content).join('\n');
    for (let p = 0; p < 12; p++) for (let s = 0; s < 2; s++) expect(whole).toContain(`段${p}-${s}：`);
    expect(whole).toContain('尚无出处：一般知识');
  });

  it('removes the parts a shorter version no longer has, and every part of a deleted page', async () => {
    const run = writeback();
    rewriteLead(longLead('段'), T0);
    await run.tick(at(WRITEBACK_QUIET_MS));
    expect(pageMemories()).toHaveLength(2);

    rewriteLead('短了。', at(10 * MIN));
    const remove = vi.spyOn(cli, 'remove').mockRejectedValueOnce(new WikiMemoryCliError(REJECTED));
    await run.tick(at(16 * MIN));
    expect(events.at(-1)!.detail).toMatchObject({ kind: 'wiki.memory-writeback-failed', pageId, reason: 'cli-failed' });
    expect(pageMemories()).toHaveLength(2);
    await run.tick(at(16 * MIN + 1000));
    expect(remove).toHaveBeenCalledTimes(1);
    await run.tick(at(17 * MIN));
    expect(pageMemories().map(([id]) => id)).toEqual([pageMemoryId(pageId)]);
    expect(cli.memories.get(pageMemoryId(pageId))!.title).toBe('间隔重复（Spaced repetition）');
    expect(cli.memories.get(pageMemoryId(pageId))!.content).toContain('短了。');
    expect(cli.calls).toContain(`remove ${pageMemoryIds(pageId, 2)[1]}`);

    rewriteLead(longLead('又长'), at(20 * MIN));
    await run.tick(at(26 * MIN));
    expect(pageMemories()).toHaveLength(2);
    db.prepare(`UPDATE pages SET status = 'deleted' WHERE id = ?`).run(pageId);
    await run.tick(at(27 * MIN));
    expect(pageMemories()).toEqual([]);
    expect(events.at(-1)!.detail).toMatchObject({ kind: 'wiki.memory-written', operation: 'remove' });
  });
});

describe('a write the memory store refuses for its content', () => {
  it('is recorded once as a permanent failure and tried again only for a new page version', async () => {
    const run = writeback();
    cli.rejectNext = 1;
    await run.tick(at(WRITEBACK_QUIET_MS));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      severity: 'warn',
      detail: {
        kind: 'wiki.memory-writeback-failed',
        pageId,
        pageVersion: readPage(db, pageId)!.version,
        operation: 'write',
        reason: 'rejected',
        error: REJECTED,
      },
    });

    cli.calls = [];
    for (const hours of [1, 2, 5, 24]) await run.tick(at(WRITEBACK_QUIET_MS + hours * 60 * MIN));
    expect(cli.calls).toEqual([]);
    expect(events).toHaveLength(1);

    rewriteLead('新的一版。', at(25 * 60 * MIN));
    await run.tick(at(25 * 60 * MIN + WRITEBACK_QUIET_MS));
    expect(cli.memories.get(pageMemoryId(pageId))!.content).toContain('新的一版。');
    expect(events.at(-1)!.detail).toMatchObject({ kind: 'wiki.memory-written' });
  });

  it('keeps retrying other failures on the backoff, but a new page version does not wait for it', async () => {
    const run = writeback();
    cli.failNext = 100;
    for (const minutes of [0, 1, 3, 7, 15]) await run.tick(at(WRITEBACK_QUIET_MS + minutes * MIN));
    expect(events.at(-1)!.detail).toMatchObject({ reason: 'cli-failed', failures: 5 });

    cli.failNext = 0;
    rewriteLead('出了新版本。', at(WRITEBACK_QUIET_MS + 16 * MIN));
    await run.tick(at(2 * WRITEBACK_QUIET_MS + 16 * MIN));
    expect(cli.memories.get(pageMemoryId(pageId))!.content).toContain('出了新版本。');
  });
});

describe('a Lody conversation as a source', () => {
  it('is written as each turn with its author, time and words', async () => {
    const lody = insertCitation(
      db,
      {
        pageId,
        kind: 'external',
        title: '论文讨论',
        locator: { channel: 'Lody', snapshotId: 'snap-1', positions: [3, 4], at: '2026-11-20T10:00:00.000Z' },
        quoted: JSON.stringify([
          { role: 'user', author: '读者甲', text: '这篇的实验够吗？', timestamp: '2026-11-20T10:00:00.000Z' },
          { role: 'assistant', author: 'Claude', text: '样本只有 40 人。', timestamp: '2026-11-20T10:01:30.000Z' },
        ]),
        createdBy: 'soul_agent',
        basis: BASIS,
      },
      T0,
    );
    const version = readPage(db, pageId)!.sections.find((section) => section.id === leadId)!.version;
    writeSection(
      db,
      {
        pageId,
        sectionId: leadId,
        baseVersion: version,
        heading: null,
        paragraphs: [[{ text: '那项实验样本不大。', citations: [lody.citationId] }]],
        summary: '改写导语',
        basis: BASIS,
      },
      T0,
    );
    await writeback().tick(at(WRITEBACK_QUIET_MS));
    const content = cli.memories.get(pageMemoryId(pageId))!.content;
    expect(content).toContain('论文讨论');
    expect(content).toContain('> 读者甲（2026-11-20 10:00 UTC）：这篇的实验够吗？');
    expect(content).toContain('> Claude（2026-11-20 10:01 UTC）：样本只有 40 人。');
    expect(content).not.toContain('"role"');
  });
});

describe('the memory store command line', () => {
  let dir: string;
  let hostEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-nmem-'));
    const script = path.join(dir, 'nmem');
    fs.writeFileSync(
      script,
      [
        '#!/bin/sh',
        'if [ "${NMEM_SPACE+x}" = x ]; then echo "unexpected inherited space" >&2; exit 1; fi',
        `printf '%s\\n' "$*" >> "${dir}/args"`,
        `cat > "${dir}/stdin-$#"`,
        'case "$*" in',
        `  *"memories add"*) if [ -f "${dir}/reject" ]; then echo "${REJECTED}" >&2; exit 1; fi; echo "{}" ;;`,
        `  *"memories show"*) if [ -f "${dir}/memory.json" ]; then cat "${dir}/memory.json"; else echo "Error: /memories/x returned 404: Memory not found: x" >&2; exit 1; fi ;;`,
        '  *) echo "{}" ;;',
        'esac',
      ].join('\n'),
      { mode: 0o755 },
    );
    const values: Record<string, string> = {
      NMEM_API_URL: 'https://mem.example.test',
      NMEM_API_KEY: 'k',
      NMEM_BIN: script,
    };
    hostEnv = { PATH: process.env.PATH ?? '', NMEM_SPACE: 'synthetic-host-space' };
    nmemSettings.set({
      get: (key: string) => values[key],
      processEnv: () => hostEnv,
    } as never);
    resetNmemBinCache();
  });

  afterEach(() => {
    resetNmemBinCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('upserts by id with the labels and the page on stdin, reads labels back and deletes by id', async () => {
    expect(nmemWikiMemoryCli.available()).toBe(true);
    expect(await nmemWikiMemoryCli.show('mem-1')).toBeNull();

    await nmemWikiMemoryCli.upsert({
      memoryId: 'mem-1',
      title: '间隔重复',
      content: '# 间隔重复\n正文',
      labels: ['百科页', 'wiki-page:pg_1'],
    });
    fs.writeFileSync(
      path.join(dir, 'memory.json'),
      JSON.stringify({ id: 'mem-1', labels: [{ name: '百科页' }, 'wiki-page:pg_1'] }),
    );
    expect(await nmemWikiMemoryCli.show('mem-1')).toEqual({ labels: ['百科页', 'wiki-page:pg_1'] });
    await nmemWikiMemoryCli.remove('mem-1');
    expect(hostEnv.NMEM_SPACE).toBe('synthetic-host-space');

    const args = fs.readFileSync(path.join(dir, 'args'), 'utf8').trim().split('\n');
    expect(args).toEqual([
      '--json memories show mem-1',
      '--json memories add --stdin --id mem-1 -t 间隔重复 -s nanoclaw-wiki -l 百科页 -l wiki-page:pg_1',
      '--json memories show mem-1',
      '--json memories delete --force mem-1',
    ]);
    expect(fs.readFileSync(path.join(dir, 'stdin-14'), 'utf8')).toBe('# 间隔重复\n正文');
  });

  it('reports a refused write so the writeback stops retrying it', async () => {
    fs.writeFileSync(path.join(dir, 'reject'), '');
    const run = createMemoryWriteback({
      db: () => db,
      settings: () => ({ on: true }),
      cli: nmemWikiMemoryCli,
      recordEvent: (input) => events.push(input),
    });
    await run.tick(at(WRITEBACK_QUIET_MS));
    expect(events.at(-1)!.detail).toMatchObject({ reason: 'rejected', error: REJECTED });
    await run.tick(at(WRITEBACK_QUIET_MS + 2 * 60 * MIN));
    const adds = fs
      .readFileSync(path.join(dir, 'args'), 'utf8')
      .split('\n')
      .filter((line) => line.includes('memories add'));
    expect(adds).toHaveLength(1);
  });

  it('is unavailable without a configured memory server', () => {
    nmemSettings.set({ get: () => undefined, processEnv: () => ({}) } as never);
    expect(nmemWikiMemoryCli.available()).toBe(false);
  });
});

describe('the people and events a page names', () => {
  it('writes the page again once a linked entity is gone in Chronicle, though the page version did not change', async () => {
    let live = true;
    const lookup = (ids: readonly number[]) =>
      new Map(ids.map((id) => [id, { id, type: 'person', displayName: '示例师傅', live }] as const));
    db.prepare(
      `INSERT INTO page_entities (page_id, entity_id, note, display_name, position, created_at) VALUES (?, 41, ?, '示例师傅', 0, ?)`,
    ).run(pageId, '建议先磨刨刃再开料', T0.toISOString());
    const run = createMemoryWriteback({
      db: () => db,
      settings: writebackSettingsFrom({ get: () => switchValue }),
      cli,
      recordEvent: (input) => events.push(input),
      entities: () => lookup,
    });
    await run.tick(at(WRITEBACK_QUIET_MS));
    expect(cli.memories.get(pageMemoryId(pageId))!.content).toContain('- 示例师傅：建议先磨刨刃再开料');
    cli.calls = [];
    await run.tick(at(WRITEBACK_QUIET_MS + WRITEBACK_ENTITY_SCAN_MS));
    expect(cli.calls).toEqual([]);
    live = false;
    await run.tick(at(WRITEBACK_QUIET_MS + 2 * WRITEBACK_ENTITY_SCAN_MS));
    expect(cli.memories.get(pageMemoryId(pageId))!.content).not.toContain('示例师傅');
    cli.calls = [];
    await run.tick(at(WRITEBACK_QUIET_MS + 3 * WRITEBACK_ENTITY_SCAN_MS));
    expect(cli.calls).toEqual([]);
  });
});
