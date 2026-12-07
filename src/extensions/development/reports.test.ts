import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { renderReport, syncReports } from './reports.js';
import type { ArchiveOutcome } from './store.js';
import type { WorkExecution, WorkItem } from './types.js';
import { productFailure } from '../../shared/i18n/product-errors.js';

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true })));
const item = {
  id: 'KFT-1',
  title: '测试故障',
  module: '接收消息',
  purpose: '保存消息',
  impact: '消息可能丢失',
  sources: ['original.md'],
} as WorkItem;
function fixture(): WorkExecution {
  return {
    id: 'exec-1',
    itemId: item.id,
    role: 'implementation',
    agent: 'worker',
    session: 'session',
    topic: 'topic',
    worktree: '/worktree',
    status: 'completed',
    startedAt: '2026-09-10',
    deadline: '',
    finishedAt: '2026-09-11',
    report: {
      summary: '增加消息保存重试',
      changes: ['有限次数重试'],
      evidence: ['测试通过'],
      remaining: [],
      revision: 'abc',
      usage: { inputTokens: null, cachedTokens: 0, outputTokens: 12 },
    },
    archive: { status: 'pending', reference: null, error: null },
  };
}

it('distinguishes absent usage from measured zero and includes system purpose', () => {
  const text = renderReport(item, fixture());
  expect(text).toContain('用途：保存消息');
  expect(text).toContain('输入：未提供；缓存：0；输出：12');
});

it.each([
  ['zh-CN', '模块与影响', '身份更正'],
  ['en', 'Module and impact', 'Identity corrections'],
  ['zh-HK', '模組與影響', '身份更正'],
  ['ja', 'モジュールと影響', '実行者情報の訂正'],
] as const)('renders owned report structure in %s while preserving authored values', (locale, heading, corrections) => {
  const execution = fixture();
  execution.corrections = [
    { field: 'session', from: 'before', to: 'after', reason: '原始原因', correctedBy: 'owner', at: '2026-10-15' },
  ];
  const text = renderReport(item, execution, locale);
  expect(text).toContain(`## ${heading}`);
  expect(text).toContain(`## ${corrections}`);
  for (const raw of [
    '测试故障',
    '保存消息',
    '增加消息保存重试',
    '有限次数重试',
    '测试通过',
    '原始原因',
    'original.md',
    'before → after',
  ])
    expect(text).toContain(raw);
});

it('emits typed failures from the actual write or archive stage without guessing diagnostics', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-reports-'));
  temporary.push(root);
  const outcomes: ArchiveOutcome[] = [];
  const store = {
    pendingReports: () => [{ execution: fixture(), item }],
    markArchives: (values: ArchiveOutcome[]) => outcomes.push(...values),
  };
  const archive = vi.fn(async () => {
    throw new Error('arbitrary external diagnostic');
  });
  await syncReports(store, root, archive, 'en');
  expect(outcomes[0]).toMatchObject({
    error: 'arbitrary external diagnostic',
    failure: productFailure('development_report_archive_failed', {}),
  });
  const mkdir = vi.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => {
    throw new Error('arbitrary local diagnostic');
  });
  try {
    await syncReports(store, root, archive);
  } finally {
    mkdir.mockRestore();
  }
  expect(outcomes[1]).toMatchObject({
    error: 'arbitrary local diagnostic',
    failure: productFailure('development_report_write_failed', {}),
  });
  expect(archive).toHaveBeenCalledTimes(1);
});

it.each([
  ['not-json', 'development_report_archive_invalid_json'],
  ['{}', 'development_report_archive_missing_source_id'],
  ['{"source_id":0}', 'development_report_archive_missing_source_id'],
] as const)('types the archive producer response %s', async (response, code) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-reports-'));
  temporary.push(root);
  fs.writeFileSync(path.join(root, 'nmem'), `#!/bin/sh\nprintf '%s' '${response}'\n`, { mode: 0o755 });
  const outcomes: ArchiveOutcome[] = [];
  const store = {
    pendingReports: () => [{ execution: fixture(), item }],
    markArchives: (values: ArchiveOutcome[]) => outcomes.push(...values),
  };
  vi.stubEnv('PATH', `${root}:${process.env.PATH}`);
  try {
    await syncReports(store, root);
  } finally {
    vi.unstubAllEnvs();
  }
  expect(outcomes[0].failure).toEqual(productFailure(code, {}));
});

it('records a real archive error, retries identical bytes, then skips synced reports', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-reports-'));
  temporary.push(root);
  const execution = fixture();
  const currentItem = { ...item };
  const store = {
    pendingReports: () => (execution.archive.status === 'synced' ? [] : [{ execution, item: currentItem }]),
    markArchives: (outcomes: ArchiveOutcome[]) => {
      for (const { reference, error } of outcomes)
        execution.archive = { status: reference ? 'synced' : 'pending', reference, error };
    },
  };
  const contents: string[] = [];
  const archive = vi.fn(async (file: string) => {
    contents.push(fs.readFileSync(file, 'utf8'));
    if (contents.length === 1) throw new Error('connection refused');
    return 'src_123';
  });
  expect((await syncReports(store, root, archive)).failed[0].error).toBe('connection refused');
  expect(execution.archive.error).toBe('connection refused');
  currentItem.title = 'Changed after first attempt';
  expect((await syncReports(store, root, archive, 'ja')).synced).toEqual(['exec-1']);
  expect(contents[1]).toBe(contents[0]);
  await syncReports(store, root, archive);
  expect(archive).toHaveBeenCalledTimes(2);
});

it('renders identity corrections and archives a corrected report without rewriting the frozen one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-reports-'));
  temporary.push(root);
  const execution = fixture();
  const store = {
    pendingReports: () => (execution.archive.status === 'synced' ? [] : [{ execution, item: item }]),
    markArchives: (outcomes: ArchiveOutcome[]) => {
      for (const { reference, error } of outcomes)
        execution.archive = { status: reference ? 'synced' : 'pending', reference, error };
    },
  };
  const files: string[] = [];
  const archive = vi.fn(async (file: string) => {
    files.push(file);
    return `src_${files.length}`;
  });
  await syncReports(store, root, archive);
  const original = fs.readFileSync(files[0], 'utf8');
  execution.corrections = [
    {
      field: 'session',
      from: 'session',
      to: 'claude-1789565922987-g6vrls3k',
      reason: '领取时误填 topic 名',
      correctedBy: 'owner',
      at: '2026-09-16T15:00:00.000Z',
    },
  ];
  execution.archive = { ...execution.archive, status: 'pending' };
  await syncReports(store, root, archive);
  expect(files[1]).not.toBe(files[0]);
  expect(fs.readFileSync(files[0], 'utf8')).toBe(original);
  expect(fs.readFileSync(files[1], 'utf8')).toContain('会话 session → claude-1789565922987-g6vrls3k');
  expect(renderReport(item, fixture())).not.toContain('身份更正');
});
