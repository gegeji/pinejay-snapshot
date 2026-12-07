import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { PreviewContent } from '../../shared/channels/adapter.js';
import { buildProgressMarkdown, createTelegramProgress, telegramPreviewEnabled } from './telegram-progress.js';

interface Seen {
  method: string;
  body: Record<string, unknown>;
}

let server: http.Server;
let base: string;
let seen: Seen[] = [];
let tmp: string;
const okJson = (res: http.ServerResponse, result: unknown = true) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: true, result }));
};
const fail = (res: http.ServerResponse, status: number, description: string, extra: object = {}) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: false, error_code: status, description, ...extra }));
};
let respond: (res: http.ServerResponse, method: string, body: Record<string, unknown>) => void;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const method = (req.url ?? '').split('/').pop() ?? '';
      const body = JSON.parse(raw) as Record<string, unknown>;
      seen.push({ method, body });
      respond(res, method, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  seen = [];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-'));
  respond = (res, method) => okJson(res, method === 'sendRichMessage' ? { message_id: 42 } : true);
});

const content = (extra: Partial<PreviewContent> = {}): PreviewContent => ({
  turnId: 'turn-1',
  seq: 1,
  elapsedMs: 40_000,
  tools: [],
  ...extra,
});
const make = () => createTelegramProgress({ token: 'T', statePath: path.join(tmp, 'progress.json'), apiBase: base });
const target = { chatId: '-1001', messageThreadId: 7, turnId: 'turn-1' };

describe('buildProgressMarkdown', () => {
  it('shows only the elapsed line before any tool has run', () => {
    expect(buildProgressMarkdown(content(), 'zh-CN')).toBe('_正在处理，已用 40 秒_');
  });

  it('formats minutes and seconds from a minute on', () => {
    expect(buildProgressMarkdown(content({ elapsedMs: 150_000 }), 'zh-CN')).toBe('_正在处理，已用 2 分 30 秒_');
    expect(buildProgressMarkdown(content({ elapsedMs: 150_000 }), 'en')).toBe('_Working, 2m 30s elapsed_');
    expect(buildProgressMarkdown(content({ elapsedMs: 59_900 }), 'ja')).toBe('_処理中、経過 59秒_');
  });

  it('puts one bold status word and the tool text on each line, newest five only', () => {
    const tools = [
      { id: '0', name: 'Glob', status: 'ok' as const },
      { id: '1', name: 'Read', status: 'ok' as const },
      { id: '2', name: 'Bash', status: 'ok' as const, detail: '检查 *.ts 文件' },
      { id: '3', name: 'Edit', status: 'failed' as const },
      { id: '4', name: 'mcp__books__lookup', status: 'running' as const },
      { id: '5', name: 'Mystery', status: 'running' as const },
    ];
    expect(buildProgressMarkdown(content({ tools }), 'zh-CN')).toBe(
      [
        '**完成** 读取文件  ',
        '**完成** 运行命令：检查 \\*\\.ts 文件  ',
        '**失败** 修改文件  ',
        '**进行中** lookup  ',
        '**进行中** Mystery',
        '',
        '_正在处理，已用 40 秒_',
      ].join('\n'),
    );
  });

  it('has the status words of every locale', () => {
    const tools = [{ id: '1', name: 'Read', status: 'failed' as const }];
    expect(buildProgressMarkdown(content({ tools }), 'zh-HK')).toContain('**失敗** 讀取檔案');
    expect(buildProgressMarkdown(content({ tools }), 'en')).toContain('**Failed** Read file');
    expect(buildProgressMarkdown(content({ tools }), 'ja')).toContain('**失敗** ファイル読み込み');
  });
});

describe('telegramPreviewEnabled', () => {
  it('is off only for 0', () => {
    expect(telegramPreviewEnabled({})).toBe(true);
    expect(telegramPreviewEnabled({ NANOCLAW_TELEGRAM_PREVIEW: '0' })).toBe(false);
  });
});

describe('createTelegramProgress', () => {
  it('sends the first message into the topic without a reply target or link preview, and records it', async () => {
    const progress = make();
    await expect(progress.update(target, content())).resolves.toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe('sendRichMessage');
    expect(seen[0]!.body).toEqual({
      chat_id: '-1001',
      message_thread_id: 7,
      link_preview_options: { is_disabled: true },
      rich_message: { markdown: '_正在处理，已用 40 秒_' },
    });
    expect(JSON.parse(fs.readFileSync(path.join(tmp, 'progress.json'), 'utf8'))).toEqual([
      { chatId: '-1001', messageThreadId: 7, messageId: 42, turnId: 'turn-1' },
    ]);
  });

  it('omits the topic outside topics', async () => {
    await make().update({ chatId: '1001', turnId: 'turn-1' }, content());
    expect(seen[0]!.body).not.toHaveProperty('message_thread_id');
  });

  it('edits with rich_message afterwards, and skips content that did not change', async () => {
    const progress = make();
    await progress.update(target, content());
    await progress.update(target, content({ elapsedMs: 70_000 }));
    expect(seen[1]).toEqual({
      method: 'editMessageText',
      body: {
        chat_id: '-1001',
        message_id: 42,
        link_preview_options: { is_disabled: true },
        rich_message: { markdown: '_正在处理，已用 1 分 10 秒_' },
      },
    });
    await progress.update(target, content({ elapsedMs: 70_500 }));
    expect(seen).toHaveLength(2);
  });

  it('counts "message is not modified" as success', async () => {
    const progress = make();
    await progress.update(target, content());
    respond = (res) => fail(res, 400, 'Bad Request: message is not modified');
    await expect(progress.update(target, content({ elapsedMs: 90_000 }))).resolves.toEqual({ ok: true });
  });

  it('reports a 429 with its retry_after, and a deleted message as permanent', async () => {
    const progress = make();
    await progress.update(target, content());
    respond = (res) => fail(res, 429, 'Too Many Requests', { parameters: { retry_after: 12 } });
    await expect(progress.update(target, content({ elapsedMs: 90_000 }))).resolves.toMatchObject({
      ok: false,
      permanent: false,
      retryAfterMs: 12_000,
    });
    respond = (res) => fail(res, 400, 'Bad Request: message to edit not found');
    await expect(progress.update(target, content({ elapsedMs: 120_000 }))).resolves.toMatchObject({
      ok: false,
      permanent: true,
    });
  });

  it('retries once as escaped HTML when Telegram refuses the markup', async () => {
    let calls = 0;
    respond = (res) => {
      calls += 1;
      if (calls === 1) fail(res, 400, "Bad Request: can't parse rich message entities");
      else okJson(res, { message_id: 5 });
    };
    await expect(make().update(target, content())).resolves.toEqual({ ok: true });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.body.rich_message).toHaveProperty('html');
  });

  it('deletes the message when the turn is over', async () => {
    const progress = make();
    await progress.update(target, content());
    await progress.close('turn-1');
    expect(seen.map((s) => s.method)).toEqual(['sendRichMessage', 'deleteMessage']);
    expect(seen[1]!.body).toEqual({ chat_id: '-1001', message_id: 42 });
    expect(JSON.parse(fs.readFileSync(path.join(tmp, 'progress.json'), 'utf8'))).toEqual([]);
    await progress.close('turn-1');
    expect(seen).toHaveLength(2);
  });

  it('still removes the message when an abandoned turn closes after an edit was refused', async () => {
    const progress = make();
    await progress.update(target, content());
    respond = (res) => fail(res, 400, "Bad Request: message can't be edited");
    await expect(progress.update(target, content({ elapsedMs: 90_000 }))).resolves.toMatchObject({ permanent: true });
    respond = (res) => okJson(res);
    await progress.close('turn-1');
    expect(seen.at(-1)).toEqual({ method: 'deleteMessage', body: { chat_id: '-1001', message_id: 42 } });
  });

  it('pauses on a 429 without retry_after', async () => {
    const progress = make();
    await progress.update(target, content());
    respond = (res) => fail(res, 429, 'Too Many Requests');
    await expect(progress.update(target, content({ elapsedMs: 90_000 }))).resolves.toMatchObject({
      ok: false,
      permanent: false,
      retryAfterMs: 30_000,
    });
  });

  it('edits to the done line when deletion fails, and leaves the message when that fails too', async () => {
    const progress = make();
    await progress.update(target, content());
    respond = (res, method) => (method === 'deleteMessage' ? fail(res, 400, "can't be deleted") : okJson(res));
    await progress.close('turn-1');
    expect(seen[1]!.method).toBe('deleteMessage');
    expect(seen[2]).toEqual({
      method: 'editMessageText',
      body: { chat_id: '-1001', message_id: 42, rich_message: { markdown: '已完成' } },
    });

    respond = (res, method) => okJson(res, method === 'sendRichMessage' ? { message_id: 43 } : true);
    await progress.update({ ...target, turnId: 'turn-2' }, content({ turnId: 'turn-2' }));
    respond = (res) => fail(res, 500, 'down');
    await expect(progress.close('turn-2')).resolves.toBeUndefined();
  });

  it('edits leftovers to the interrupted line, deletes them if that fails, and empties the record', async () => {
    const statePath = path.join(tmp, 'progress.json');
    fs.writeFileSync(
      statePath,
      JSON.stringify([
        { chatId: '-1001', messageThreadId: 7, messageId: 11, turnId: 'a' },
        { chatId: '-1002', messageId: 12, turnId: 'b' },
      ]),
    );
    respond = (res, method, body) =>
      method === 'editMessageText' && body.message_id === 11 ? fail(res, 400, "can't be edited") : okJson(res);
    await createTelegramProgress({ token: 'T', statePath, apiBase: base }).cleanupLeftovers();
    expect(seen.map((s) => [s.method, s.body.message_id])).toEqual([
      ['editMessageText', 11],
      ['deleteMessage', 11],
      ['editMessageText', 12],
    ]);
    expect(seen[2]!.body.rich_message).toEqual({ markdown: '服务重启，已中断，稍后重新处理' });
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8'))).toEqual([]);
  });

  it('keeps unhandled leftovers and new messages in the record while cleanup runs', async () => {
    const statePath = path.join(tmp, 'progress.json');
    fs.writeFileSync(statePath, JSON.stringify([{ chatId: '-1002', messageId: 12, turnId: 'old' }]));
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    respond = (res, method) => {
      if (method === 'sendRichMessage') return okJson(res, { message_id: 42 });
      void held.then(() => okJson(res));
    };
    const progress = createTelegramProgress({ token: 'T', statePath, apiBase: base });
    const cleanup = progress.cleanupLeftovers();
    await progress.update(target, content());
    const saved = () =>
      (JSON.parse(fs.readFileSync(statePath, 'utf8')) as { messageId: number }[]).map((r) => r.messageId);
    expect(saved()).toEqual([12, 42]);
    release();
    await cleanup;
    expect(saved()).toEqual([42]);
  });

  it('starts cleanly without a record', async () => {
    await expect(make().cleanupLeftovers()).resolves.toBeUndefined();
    expect(seen).toHaveLength(0);
  });
});
