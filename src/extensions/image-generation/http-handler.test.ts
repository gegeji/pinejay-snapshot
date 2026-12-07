import http from 'http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createImageGenerationHttpHandler,
  IMAGE_GENERATION_PATH,
  type ImageGenerationIdentity,
} from './http-handler.js';
import type { ImageProvider } from './providers.js';

describe('createImageGenerationHttpHandler', () => {
  let server: http.Server;
  let base: string;

  function fakeProvider(bytes = Buffer.from('fake-png')): ImageProvider {
    return {
      id: 'fake',
      label: 'Fake',
      envVar: 'FAKE_IMAGE_API_KEY',
      generate: vi.fn(async () => ({ bytes, contentType: 'image/png' })),
    };
  }

  function start(opts: {
    resolveBearerIdentity: (bearer: string) => ImageGenerationIdentity | null;
    providers: Record<string, ImageProvider>;
    env?: NodeJS.ProcessEnv;
  }): Promise<void> {
    server = http.createServer(
      createImageGenerationHttpHandler({
        resolveBearerIdentity: opts.resolveBearerIdentity,
        providers: opts.providers,
        readSetting: (key) => (opts.env ?? { FAKE_IMAGE_API_KEY: 'test-key' })[key] || undefined,
      }),
    );
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        base = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  }

  afterEach(() => server?.close());

  it('401s when no bearer is supplied and never calls the provider', async () => {
    const provider = fakeProvider();
    await start({
      resolveBearerIdentity: () => ({ agentGroupId: 'g', sessionId: 's' }),
      providers: { fake: provider },
    });

    const res = await fetch(`${base}${IMAGE_GENERATION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'fake', prompt: 'x' }),
    });

    expect(res.status).toBe(401);
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it('401s an unresolvable bearer', async () => {
    const provider = fakeProvider();
    await start({ resolveBearerIdentity: () => null, providers: { fake: provider } });

    const res = await fetch(`${base}${IMAGE_GENERATION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer bogus' },
      body: JSON.stringify({ provider: 'fake', prompt: 'x' }),
    });

    expect(res.status).toBe(401);
  });

  it('400s a missing prompt without calling the provider', async () => {
    const provider = fakeProvider();
    await start({
      resolveBearerIdentity: () => ({ agentGroupId: 'g', sessionId: 's' }),
      providers: { fake: provider },
    });

    const res = await fetch(`${base}${IMAGE_GENERATION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ provider: 'fake' }),
    });

    expect(res.status).toBe(400);
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it('400s an unknown provider id', async () => {
    const provider = fakeProvider();
    await start({
      resolveBearerIdentity: () => ({ agentGroupId: 'g', sessionId: 's' }),
      providers: { fake: provider },
    });

    const res = await fetch(`${base}${IMAGE_GENERATION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ provider: 'nope', prompt: 'x' }),
    });

    const body = (await res.json()) as { error: string };
    expect(res.status).toBe(400);
    expect(body.error).toContain('nope');
  });

  it('500s with a config hint when the provider env var is unset', async () => {
    const provider = fakeProvider();
    await start({
      resolveBearerIdentity: () => ({ agentGroupId: 'g', sessionId: 's' }),
      providers: { fake: provider },
      env: {},
    });

    const res = await fetch(`${base}${IMAGE_GENERATION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ provider: 'fake', prompt: 'x' }),
    });

    const body = (await res.json()) as { error: string };
    expect(res.status).toBe(500);
    expect(body.error).toContain('FAKE_IMAGE_API_KEY');
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it('streams raw image bytes back on success and never echoes the credential', async () => {
    const provider = fakeProvider(Buffer.from('binary-png-content'));
    await start({
      resolveBearerIdentity: () => ({ agentGroupId: 'g', sessionId: 's' }),
      providers: { fake: provider },
    });

    const res = await fetch(`${base}${IMAGE_GENERATION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ provider: 'fake', prompt: 'a cat' }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    const buf = Buffer.from(await res.arrayBuffer());
    expect(buf.toString('utf8')).toBe('binary-png-content');
    expect(provider.generate).toHaveBeenCalledWith(
      { prompt: 'a cat', size: undefined, aspectRatio: undefined },
      'test-key',
      undefined,
    );
  });

  it('forwards size and aspect_ratio through to the provider', async () => {
    const provider = fakeProvider();
    await start({
      resolveBearerIdentity: () => ({ agentGroupId: 'g', sessionId: 's' }),
      providers: { fake: provider },
    });

    await fetch(`${base}${IMAGE_GENERATION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ provider: 'fake', prompt: 'x', size: '1536x1024', aspect_ratio: '16:9' }),
    });

    expect(provider.generate).toHaveBeenCalledWith(
      { prompt: 'x', size: '1536x1024', aspectRatio: '16:9' },
      'test-key',
      undefined,
    );
  });

  it('maps a provider throw to a 502 JSON error', async () => {
    const provider: ImageProvider = {
      id: 'fake',
      label: 'Fake',
      envVar: 'FAKE_IMAGE_API_KEY',
      generate: vi.fn(async () => {
        throw new Error('upstream exploded');
      }),
    };
    await start({
      resolveBearerIdentity: () => ({ agentGroupId: 'g', sessionId: 's' }),
      providers: { fake: provider },
    });

    const res = await fetch(`${base}${IMAGE_GENERATION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({ provider: 'fake', prompt: 'x' }),
    });

    const body = (await res.json()) as { error: string };
    expect(res.status).toBe(502);
    expect(body.error).toBe('upstream exploded');
  });

  it('404s an unrelated path', async () => {
    const provider = fakeProvider();
    await start({
      resolveBearerIdentity: () => ({ agentGroupId: 'g', sessionId: 's' }),
      providers: { fake: provider },
    });

    const res = await fetch(`${base}/image-generation/other`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(404);
  });
});
