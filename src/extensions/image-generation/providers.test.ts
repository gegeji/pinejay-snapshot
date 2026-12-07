import { afterEach, describe, expect, it, vi } from 'vitest';

import { ImageProviderError, imageProviders } from './providers.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('imageProviders.openai', () => {
  it('posts to the images/generations endpoint with a Bearer key and decodes b64_json', async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://api.openai.com/v1/images/generations');
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-test');
      const body = JSON.parse(init.body as string);
      expect(body).toEqual({ model: 'gpt-image-1', prompt: 'a red panda', size: '1024x1024', n: 1 });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ b64_json: Buffer.from('png-bytes').toString('base64') }] }),
      } as unknown as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await imageProviders.openai.generate({ prompt: 'a red panda' }, 'sk-test');

    expect(result.contentType).toBe('image/png');
    expect(result.bytes.toString('utf8')).toBe('png-bytes');
  });

  it('forwards an explicit size', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      expect(body.size).toBe('1536x1024');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ b64_json: 'YQ==' }] }),
      } as unknown as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await imageProviders.openai.generate({ prompt: 'x', size: '1536x1024' }, 'sk-test');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws ImageProviderError on a non-2xx response', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 429,
      text: async () => '{"error":{"message":"rate limited"}}',
    })) as unknown as typeof fetch;

    await expect(imageProviders.openai.generate({ prompt: 'x' }, 'sk-test')).rejects.toThrow(ImageProviderError);
  });

  it('throws ImageProviderError when the response is missing b64_json', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{}] }),
    })) as unknown as typeof fetch;

    await expect(imageProviders.openai.generate({ prompt: 'x' }, 'sk-test')).rejects.toThrow(/b64_json/);
  });
});

describe('imageProviders.stability', () => {
  it('posts multipart form data with a Bearer key and an Accept: image/* header, returning raw bytes', async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://api.stability.ai/v2beta/stable-image/generate/core');
      expect(init.method).toBe('POST');
      const headers = init.headers as Record<string, string>;
      expect(headers.authorization).toBe('Bearer sk-stability');
      expect(headers.accept).toBe('image/*');
      expect(init.body).toBeInstanceOf(FormData);
      const form = init.body as FormData;
      expect(form.get('prompt')).toBe('a mountain lake');
      expect(form.get('output_format')).toBe('png');
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new TextEncoder().encode('raw-png-bytes').buffer,
      } as unknown as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await imageProviders.stability.generate({ prompt: 'a mountain lake' }, 'sk-stability');

    expect(result.contentType).toBe('image/png');
    expect(Buffer.from(result.bytes).toString('utf8')).toBe('raw-png-bytes');
  });

  it('includes aspect_ratio only when supplied', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const form = init.body as FormData;
      expect(form.get('aspect_ratio')).toBe('16:9');
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) } as unknown as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await imageProviders.stability.generate({ prompt: 'x', aspectRatio: '16:9' }, 'sk-stability');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws ImageProviderError on a non-2xx response', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 401,
      text: async () => 'unauthorized',
    })) as unknown as typeof fetch;

    await expect(imageProviders.stability.generate({ prompt: 'x' }, 'bad-key')).rejects.toThrow(ImageProviderError);
  });

  it('throws ImageProviderError on an empty image response', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(0),
    })) as unknown as typeof fetch;

    await expect(imageProviders.stability.generate({ prompt: 'x' }, 'sk-stability')).rejects.toThrow(
      ImageProviderError,
    );
  });
});
