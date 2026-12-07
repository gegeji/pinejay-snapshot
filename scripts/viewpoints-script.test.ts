import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'container/skills/ask/scripts/viewpoints.py');

let tmpDir: string;
let storeRoot: string;
let inputPath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-viewpoints-'));
  storeRoot = path.join(tmpDir, 'viewpoints');
  inputPath = path.join(tmpDir, 'input.json');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeInput(payload: unknown): void {
  fs.writeFileSync(inputPath, JSON.stringify(payload), 'utf8');
}

function runViewpoints(...args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('python3', [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function add(payload: unknown): Record<string, unknown> {
  writeInput(payload);
  const result = runViewpoints('add', '--root', storeRoot, '--input', inputPath);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function dbRows(): Array<{ question: string; viewpoint: string; tags_json: string }> {
  const db = new Database(path.join(storeRoot, 'viewpoints.db'), { readonly: true });
  const rows = db
    .prepare('SELECT question, viewpoint, tags_json FROM viewpoints ORDER BY question ASC')
    .all() as Array<{ question: string; viewpoint: string; tags_json: string }>;
  db.close();
  return rows;
}

const baseSource = {
  title: 'Mutable Viewpoints',
  author: 'A. Reader',
  publication: 'Nano Review',
  url: 'https://example.test/mutable-viewpoints',
  date: '2026-06-28',
};

describe('container/skills/ask/scripts/viewpoints.py', () => {
  it('uses viewpoints.db and updates the same article/question when the reader supplements an answer', () => {
    const first = add({
      question: '这篇文章讲了什么？',
      viewpoint: '先记录一个概要。',
      language: 'zh',
      topic: 'reading/mutable-viewpoints',
      source: baseSource,
      tags: ['summary'],
    });
    expect(first).toMatchObject({ added: 1, updated: 0, total_entries: 1 });

    const second = add({
      question: '这篇文章讲了什么？',
      viewpoint: '后来补充机制层面的理解。',
      language: 'zh',
      topic: 'reading/mutable-viewpoints',
      source: baseSource,
      quote: 'mutable records',
      tags: ['mechanism'],
    });
    expect(second).toMatchObject({ added: 0, updated: 1, total_entries: 1 });

    expect(fs.existsSync(path.join(storeRoot, 'viewpoints.db'))).toBe(true);
    const rows = dbRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].viewpoint).toContain('先记录一个概要。');
    expect(rows[0].viewpoint).toContain('后来补充机制层面的理解。');
    expect(JSON.parse(rows[0].tags_json)).toEqual(['summary', 'mechanism']);

    const recent = JSON.parse(fs.readFileSync(path.join(storeRoot, 'recent.json'), 'utf8')) as Array<{
      viewpoint: string;
    }>;
    expect(recent).toHaveLength(1);
    expect(recent[0].viewpoint).toContain('后来补充机制层面的理解。');
  });

  it('creates a separate row when the reader answers another one of the three questions', () => {
    add({
      question: '这篇文章讲了什么？',
      viewpoint: '概要回答。',
      language: 'zh',
      topic: 'reading/mutable-viewpoints',
      source: baseSource,
    });

    const result = add({
      question: '文章的主要判断是什么？',
      viewpoint: '它主要判断旧结构需要改。',
      language: 'zh',
      topic: 'reading/mutable-viewpoints',
      source: baseSource,
    });

    expect(result).toMatchObject({ added: 1, updated: 0, total_entries: 2 });
    expect(dbRows().map((row) => row.question)).toEqual(['文章的主要判断是什么？', '这篇文章讲了什么？']);
  });

  it('imports legacy entries.jsonl into viewpoints.db on reindex', () => {
    fs.mkdirSync(storeRoot, { recursive: true });
    fs.writeFileSync(
      path.join(storeRoot, 'entries.jsonl'),
      JSON.stringify({
        question: 'legacy q',
        viewpoint: 'legacy viewpoint',
        topic: 'legacy/topic',
        source: { title: 'Legacy Article' },
      }) + '\n',
      'utf8',
    );

    const result = runViewpoints('reindex', '--root', storeRoot);

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ reindexed: true, total_entries: 1 });
    expect(dbRows()).toMatchObject([{ question: 'legacy q', viewpoint: 'legacy viewpoint' }]);
  });
});
