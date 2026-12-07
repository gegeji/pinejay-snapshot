import http from 'http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  registerRawWebhookRoute,
  registerWebhookAdapter,
  stopWebhookServer,
  unregisterWebhookRoute,
} from './webhook-server.js';

const TEST_PORT = 38173;

beforeEach(() => {
  process.env.WEBHOOK_PORT = String(TEST_PORT);
});

afterEach(async () => {
  await stopWebhookServer();
  delete process.env.WEBHOOK_PORT;
});

describe('webhook-server — raw route registration', () => {
  it('serves a registered raw route at /webhook/{name} on the shared server', async () => {
    await registerRawWebhookRoute('my-route', async (req) => {
      const body = await req.text();
      return new Response(JSON.stringify({ echoed: body, method: req.method }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    });

    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/webhook/my-route`, {
      method: 'POST',
      body: 'hello',
    });
    expect(res.status).toBe(202);
    const json = (await res.json()) as { echoed: string; method: string };
    expect(json.echoed).toBe('hello');
    expect(json.method).toBe('POST');
  });

  it('returns 404 for an unregistered route name', async () => {
    await registerRawWebhookRoute('known-route', async () => new Response('ok'));

    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/webhook/unknown-route`);
    expect(res.status).toBe(404);
  });

  it('throws on registering a route name that is already taken (raw vs raw)', async () => {
    await registerRawWebhookRoute('dup-route', async () => new Response('ok'));
    await expect(registerRawWebhookRoute('dup-route', async () => new Response('ok'))).rejects.toThrow(
      /already registered/,
    );
  });

  it('throws on registering a route name already taken by a chat-sdk adapter', async () => {
    const fakeChat = { webhooks: { 'taken-name': async () => new Response('ok') } } as unknown as Parameters<
      typeof registerWebhookAdapter
    >[0];
    await registerWebhookAdapter(fakeChat, 'taken-name');
    await expect(registerRawWebhookRoute('taken-name', async () => new Response('ok'))).rejects.toThrow(
      /already registered/,
    );
  });

  it('unregisterWebhookRoute removes the last route and closes the shared listener', async () => {
    await registerRawWebhookRoute('removable', async () => new Response('ok'));
    const before = await fetch(`http://127.0.0.1:${TEST_PORT}/webhook/removable`);
    expect(before.status).toBe(200);

    await unregisterWebhookRoute('removable');

    await expect(fetch(`http://127.0.0.1:${TEST_PORT}/webhook/removable`)).rejects.toThrow();
  });

  it('lets the same route name be re-registered after unregistering (no stale collision)', async () => {
    await registerRawWebhookRoute('reusable', async () => new Response('v1'));
    await unregisterWebhookRoute('reusable');
    await expect(registerRawWebhookRoute('reusable', async () => new Response('v2'))).resolves.toBeUndefined();
  });
});

describe('webhook-server — bind failure', () => {
  const BUSY_PORT = 38174;

  it('rejects registration on bind failure and permits a later real bind', async () => {
    const blocker = http.createServer((_req, res) => res.end('blocker'));
    await new Promise<void>((resolve) => blocker.listen(BUSY_PORT, '0.0.0.0', resolve));
    process.env.WEBHOOK_PORT = String(BUSY_PORT);

    try {
      await expect(registerRawWebhookRoute('bind-fail', async () => new Response('unreachable'))).rejects.toMatchObject(
        { code: 'EADDRINUSE' },
      );
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    await registerRawWebhookRoute('bind-retry', async () => new Response('ok'));

    let res: Response | null = null;
    for (let attempt = 0; attempt < 20 && !res; attempt++) {
      try {
        res = await fetch(`http://127.0.0.1:${BUSY_PORT}/webhook/bind-retry`);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    expect(res?.status).toBe(200);
    expect(await res?.text()).toBe('ok');
  });
});

describe('webhook-server — route drain', () => {
  it('starts tracking when a request selects the route, before its body is complete', async () => {
    let handledBody = '';
    await registerRawWebhookRoute('slow-body', async (req) => {
      handledBody = await req.text();
      return new Response('accepted');
    });

    let continueUpload!: () => void;
    const uploadMayContinue = new Promise<void>((resolve) => {
      continueUpload = resolve;
    });
    let request!: http.ClientRequest;
    const originalResponse = new Promise<{ status: number; body: string }>((resolve, reject) => {
      request = http.request(
        {
          host: '127.0.0.1',
          port: TEST_PORT,
          path: '/webhook/slow-body',
          method: 'POST',
          headers: { Expect: '100-continue', 'Content-Length': '5' },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          res.on('error', reject);
        },
      );
      request.on('continue', continueUpload);
      request.on('error', reject);
      request.flushHeaders();
    });

    await uploadMayContinue;
    await new Promise<void>((resolve) => setImmediate(resolve));

    let unregisterSettled = false;
    const unregistering = unregisterWebhookRoute('slow-body').then(() => {
      unregisterSettled = true;
    });
    await Promise.resolve();
    expect(unregisterSettled).toBe(false);

    const after = await fetch(`http://127.0.0.1:${TEST_PORT}/webhook/slow-body`);
    expect(after.status).toBe(404);

    request.end('hello');
    await expect(originalResponse).resolves.toEqual({ status: 200, body: 'accepted' });
    await unregistering;
    expect(handledBody).toBe('hello');
  });

  it('waits for a raw handler that already started while rejecting new requests', async () => {
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let releaseHandler!: () => void;
    const handlerMayFinish = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    await registerRawWebhookRoute('slow-handler', async () => {
      signalStarted();
      await handlerMayFinish;
      return new Response('done');
    });

    const originalRequest = new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port: TEST_PORT,
          path: '/webhook/slow-handler',
          method: 'POST',
          agent: false,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          res.on('error', reject);
        },
      );
      request.on('error', reject);
      request.end('ready');
    });
    await started;

    let unregisterSettled = false;
    const unregistering = unregisterWebhookRoute('slow-handler').then(() => {
      unregisterSettled = true;
    });
    await Promise.resolve();
    expect(unregisterSettled).toBe(false);
    const afterStatus = await new Promise<number>((resolve, reject) => {
      const probe = http.get(
        { host: '127.0.0.1', port: TEST_PORT, path: '/webhook/slow-handler', agent: false },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      probe.on('error', reject);
    });
    expect(afterStatus).toBe(404);

    releaseHandler();
    await expect(originalRequest).resolves.toEqual({ status: 200, body: 'done' });
    await unregistering;
  });

  it('waits for Chat SDK waitUntil work after the HTTP response finishes', async () => {
    let releaseBackground!: () => void;
    const background = new Promise<void>((resolve) => {
      releaseBackground = resolve;
    });
    const fakeChat = {
      webhooks: {
        sdk: async (_req: Request, options: { waitUntil(task: Promise<unknown>): void }) => {
          options.waitUntil(background);
          return new Response('ack');
        },
      },
    } as unknown as Parameters<typeof registerWebhookAdapter>[0];
    await registerWebhookAdapter(fakeChat, 'sdk');

    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/webhook/sdk`, { method: 'POST', body: 'event' });
    expect(await response.text()).toBe('ack');

    let unregisterSettled = false;
    const unregistering = unregisterWebhookRoute('sdk').then(() => {
      unregisterSettled = true;
    });
    await Promise.resolve();
    expect(unregisterSettled).toBe(false);
    const after = await fetch(`http://127.0.0.1:${TEST_PORT}/webhook/sdk`);
    expect(after.status).toBe(404);

    releaseBackground();
    await unregistering;
  });
});

describe('webhook-server — request body size cap', () => {
  const SMALL_CAP = 64;

  beforeEach(() => {
    process.env.WEBHOOK_MAX_BODY_BYTES = String(SMALL_CAP);
  });

  afterEach(() => {
    delete process.env.WEBHOOK_MAX_BODY_BYTES;
  });

  it('rejects with 413 (Content-Length pre-check) before the route handler runs', async () => {
    let handlerCalled = false;
    await registerRawWebhookRoute('body-cap-declared', async (req) => {
      handlerCalled = true;
      await req.text();
      return new Response('ok');
    });

    const oversized = 'x'.repeat(SMALL_CAP * 4);
    let res: Response | null;
    try {
      res = await fetch(`http://127.0.0.1:${TEST_PORT}/webhook/body-cap-declared`, {
        method: 'POST',
        body: oversized,
      });
    } catch {
      res = null;
    }

    if (res) expect(res.status).toBe(413);
    expect(handlerCalled).toBe(false);
  });

  it('rejects with 413 (mid-read running-total check) when Content-Length is absent — chunked body', async () => {
    let handlerCalled = false;
    await registerRawWebhookRoute('body-cap-chunked', async (req) => {
      handlerCalled = true;
      await req.text();
      return new Response('ok');
    });

    const oversized = new TextEncoder().encode('y'.repeat(SMALL_CAP * 4));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversized);
        controller.close();
      },
    });

    let res: Response | null;
    try {
      res = await fetch(`http://127.0.0.1:${TEST_PORT}/webhook/body-cap-chunked`, {
        method: 'POST',
        body: stream,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' });
    } catch {
      res = null;
    }

    if (res) expect(res.status).toBe(413);
    expect(handlerCalled).toBe(false);
  });

  it('still accepts a body at or under the cap', async () => {
    await registerRawWebhookRoute('body-cap-ok', async (req) => {
      const body = await req.text();
      return new Response(JSON.stringify({ len: body.length }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    });

    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/webhook/body-cap-ok`, {
      method: 'POST',
      body: 'z'.repeat(SMALL_CAP),
    });

    expect(res.status).toBe(202);
    const json = (await res.json()) as { len: number };
    expect(json.len).toBe(SMALL_CAP);
  });
});

describe('webhook-server — error handling after headers are flushed', () => {
  it('ends the response instead of throwing when the body stream fails mid-flight', async () => {
    await registerRawWebhookRoute('streaming-route', async () => {
      let sentFirstChunk = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sentFirstChunk) {
            sentFirstChunk = true;
            controller.enqueue(new TextEncoder().encode('partial'));
            return;
          }
          throw new Error('upstream dropped');
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } });
    });

    const received = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: TEST_PORT, path: '/webhook/streaming-route', method: 'POST' },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            text += chunk;
          });
          res.on('end', () => resolve(text));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.setTimeout(4000, () => {
        req.destroy();
        reject(new Error('connection hung: response was never ended'));
      });
      req.end('go');
    });

    expect(received).toContain('partial');

    await unregisterWebhookRoute('streaming-route');
  });
});
