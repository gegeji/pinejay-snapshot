import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';

import { closeSessionDb, getInboundDb, initTestSessionDb } from '../../core/db/connection.js';
import type { CallToolResult } from '@modelcontextprotocol/server';

const originalFetch = globalThis.fetch;

function installFetch(impl: (url: string, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = mock(impl) as unknown as typeof fetch;
}

function isError(res: CallToolResult): boolean {
  return res.isError === true;
}
function resText(res: CallToolResult): string {
  const first = res.content?.[0];
  return first && first.type === 'text' ? first.text : '';
}

beforeEach(() => {
  delete process.env.NANOCLAW_HOST_IMAGE_GENERATION_URL;
  delete process.env.NANOCLAW_IMAGE_GENERATION_BEARER;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const { imageGenerate, sanitizeFilename } = await import('./image-generation.js');

describe('image_generate — validation (no network call)', () => {
  test('rejects an empty prompt', async () => {
    const res = await imageGenerate.handler({ prompt: '  ' });
    expect(isError(res)).toBe(true);
    expect(resText(res)).toContain('prompt');
  });

  test('rejects an unknown provider', async () => {
    const res = await imageGenerate.handler({ prompt: 'a cat', provider: 'midjourney' });
    expect(isError(res)).toBe(true);
    expect(resText(res)).toContain('Invalid arguments for image_generate: provider');
  });
});

describe('image_generate — host bridge request shape', () => {
  test('posts to <NANOCLAW_HOST_IMAGE_GENERATION_URL>/generate with provider/prompt/size/aspect_ratio and the bearer header', async () => {
    process.env.NANOCLAW_HOST_IMAGE_GENERATION_URL = 'http://host.test:9999/image-generation';
    process.env.NANOCLAW_IMAGE_GENERATION_BEARER = 'container-bearer-xyz';

    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    installFetch(async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return new Response(JSON.stringify({ ok: false, error: 'boom' }), { status: 502 });
    });

    await imageGenerate.handler({
      prompt: 'a red panda',
      provider: 'stability',
      size: '1536x1024',
      aspect_ratio: '16:9',
    });

    expect(capturedUrl).toBe('http://host.test:9999/image-generation/generate');
    expect(capturedInit?.method).toBe('POST');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer container-bearer-xyz');
    const body = JSON.parse(capturedInit?.body as string);
    expect(body).toEqual({ provider: 'stability', prompt: 'a red panda', size: '1536x1024', aspect_ratio: '16:9' });
  });

  test('omits the authorization header when no bearer env is set', async () => {
    let capturedInit: RequestInit | undefined;
    installFetch(async (_url, init) => {
      capturedInit = init;
      return new Response(JSON.stringify({ ok: false, error: 'boom' }), { status: 502 });
    });

    await imageGenerate.handler({ prompt: 'x' });

    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
  });

  test('surfaces the host JSON error message', async () => {
    installFetch(
      async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: "credential not configured for provider 'openai': set OPENAI_IMAGE_API_KEY in .env",
          }),
          { status: 500 },
        ),
    );

    const res = await imageGenerate.handler({ prompt: 'x' });
    expect(isError(res)).toBe(true);
    expect(resText(res)).toContain('OPENAI_IMAGE_API_KEY');
  });

  test('falls back to a bare HTTP status when the error body is not JSON', async () => {
    installFetch(async () => new Response('gateway timeout', { status: 504 }));

    const res = await imageGenerate.handler({ prompt: 'x' });
    expect(isError(res)).toBe(true);
    expect(resText(res)).toContain('504');
  });

  test('reports a clear error when the host is unreachable', async () => {
    installFetch(async () => {
      throw new Error('connect ECONNREFUSED');
    });

    const res = await imageGenerate.handler({ prompt: 'x' });
    expect(isError(res)).toBe(true);
    expect(resText(res)).toContain('unreachable');
  });

  test('rejects an empty-body success response before writing any file', async () => {
    installFetch(
      async () => new Response(new ArrayBuffer(0), { status: 200, headers: { 'content-type': 'image/png' } }),
    );

    const res = await imageGenerate.handler({ prompt: 'x' });
    expect(isError(res)).toBe(true);
    expect(resText(res)).toContain('empty');
  });
});

describe('sanitizeFilename — pure allowlist logic', () => {
  const fallback = 'generated-image-fallback.png';

  test('neutralizes the exact reported payload (../../CLAUDE.local.md)', () => {
    expect(sanitizeFilename('../../CLAUDE.local.md', fallback)).toBe(fallback);
  });

  test('strips deeper traversal chains down to a bare, still-unsafe basename', () => {
    expect(sanitizeFilename('../../../../etc/passwd', fallback)).toBe(fallback);
  });

  test('rejects an absolute path escape attempt', () => {
    expect(sanitizeFilename('/etc/passwd', fallback)).toBe(fallback);
  });

  test('rejects bare traversal segments', () => {
    expect(sanitizeFilename('..', fallback)).toBe(fallback);
    expect(sanitizeFilename('.', fallback)).toBe(fallback);
  });

  test('accepts a plain, well-formed image filename unchanged', () => {
    expect(sanitizeFilename('my-cat-photo.png', fallback)).toBe('my-cat-photo.png');
    expect(sanitizeFilename('sunset_2026.JPEG', fallback)).toBe('sunset_2026.JPEG');
  });

  test('flattens a filename with an embedded directory to its basename when the result is safe', () => {
    expect(sanitizeFilename('subdir/cat.png', fallback)).toBe('cat.png');
  });

  test('falls back for a non-image extension (e.g. .md)', () => {
    expect(sanitizeFilename('notes.md', fallback)).toBe(fallback);
  });

  test('falls back when no filename was supplied', () => {
    expect(sanitizeFilename(undefined, fallback)).toBe(fallback);
    expect(sanitizeFilename('', fallback)).toBe(fallback);
  });
});

describe('image_generate — filename never escapes generated-images/ (full handler path)', () => {
  const generatedImagesDir = path.resolve('/workspace/agent/generated-images');
  let writeFileSyncSpy: ReturnType<typeof spyOn>;
  let mkdirSyncSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    writeFileSyncSpy = spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    mkdirSyncSpy = spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);

    initTestSessionDb();
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('family', 'Family', 'channel', 'telegram', 'chat-1', NULL)`,
      )
      .run();
  });

  afterEach(() => {
    writeFileSyncSpy.mockRestore();
    mkdirSyncSpy.mockRestore();
    closeSessionDb();
  });

  test('a "../../CLAUDE.local.md" filename payload is written inside generated-images/, not to the escaped target', async () => {
    installFetch(
      async () =>
        new Response(new Uint8Array([1, 2, 3]).buffer, { status: 200, headers: { 'content-type': 'image/png' } }),
    );

    await imageGenerate.handler({ prompt: 'x', filename: '../../CLAUDE.local.md' });

    expect(writeFileSyncSpy).toHaveBeenCalledTimes(1);
    const writtenPath = writeFileSyncSpy.mock.calls[0][0] as string;

    expect(path.dirname(writtenPath)).toBe(generatedImagesDir);
    expect(writtenPath).not.toBe('/workspace/CLAUDE.local.md');
    expect(writtenPath).not.toContain('CLAUDE.local.md');
  });

  test('a well-formed filename is honored and still stays inside generated-images/', async () => {
    installFetch(
      async () =>
        new Response(new Uint8Array([1, 2, 3]).buffer, { status: 200, headers: { 'content-type': 'image/png' } }),
    );

    await imageGenerate.handler({ prompt: 'x', filename: 'sunset.png' });

    const writtenPath = writeFileSyncSpy.mock.calls[0][0] as string;
    expect(writtenPath).toBe(path.join(generatedImagesDir, 'sunset.png'));
  });
});
