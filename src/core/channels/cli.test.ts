import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const dirs = vi.hoisted(() => {
  // Built without importing `os` — vi.hoisted runs above the import block.
  // Kept short on purpose: a Unix socket path is capped near 104 bytes on
  // macOS, so a long temp prefix makes bind() fail with EINVAL.
  const base = (process.env.TMPDIR || '/tmp').replace(/\/+$/, '');
  return { dataDir: `${base}/nc-cli-${process.pid}` };
});

vi.mock('../../shared/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/config.js')>()),
  DATA_DIR: dirs.dataDir,
}));

import type { ChannelAdapter, ChannelSetup } from '../../shared/channels/adapter.js';
import {
  authorizeTestDeliveryCapture,
  clearTestDeliveryCaptures,
  testDeliveryCaptureAddress,
} from '../delivery/test-delivery-capture.js';
import { createCliAdapter } from './cli.js';

const SOCK = path.join(dirs.dataDir, 'cli.sock');
const CAPTURE_TOKEN = '00000000-0000-4000-8000-000000000001'; // gitleaks:allow -- Synthetic fixture or example; no live credential.
const CAPTURE_CHANNEL = 'nanoclaw-test-capture';

function fakeSetup(): ChannelSetup {
  return {
    onInbound: vi.fn(async () => {}),
    onInboundEvent: vi.fn(async () => {}),
    onMetadata: vi.fn(),
    onAction: vi.fn(),
  };
}

interface Client {
  socket: net.Socket;
  lines: string[];
  closed: boolean;
  send(payload: unknown): void;
  raw(text: string): void;
}

const clients: Client[] = [];

async function connect(): Promise<Client> {
  const socket = net.connect(SOCK);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const client: Client = {
    socket,
    lines: [],
    closed: false,
    send: (payload) => void socket.write(JSON.stringify(payload) + '\n'),
    raw: (text) => void socket.write(text),
  };
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      client.lines.push(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
    }
  });
  socket.on('close', () => {
    client.closed = true;
  });
  socket.on('error', () => {});
  clients.push(client);
  return client;
}

async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 30));
}

let adapter: ChannelAdapter;
let setup: ChannelSetup;

beforeAll(() => {
  fs.mkdirSync(dirs.dataDir, { recursive: true });
});

afterAll(() => {
  fs.rmSync(dirs.dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  clearTestDeliveryCaptures();
  adapter = createCliAdapter();
  setup = fakeSetup();
  await adapter.setup(setup);
});

afterEach(async () => {
  for (const c of clients) c.socket.destroy();
  clients.length = 0;
  await adapter.teardown();
});

function inboundCalls(): Array<[string, string | null, { kind: string; content: Record<string, unknown> }]> {
  return (setup.onInbound as ReturnType<typeof vi.fn>).mock.calls as never;
}

function eventCalls(): Array<
  [
    {
      channelType: string;
      platformId: string;
      threadId: string | null;
      message: { id: string; content: string };
      replyTo?: unknown;
    },
  ]
> {
  return (setup.onInboundEvent as ReturnType<typeof vi.fn>).mock.calls as never;
}

describe('CLI channel setup and teardown', () => {
  it('binds the data-dir socket with owner-only permissions', () => {
    expect(adapter.isConnected()).toBe(true);
    expect(fs.statSync(SOCK).isSocket()).toBe(true);
    expect(fs.statSync(SOCK).mode & 0o777).toBe(0o600);
  });

  it('teardown closes the server and removes the socket file', async () => {
    await adapter.teardown();
    expect(adapter.isConnected()).toBe(false);
    expect(fs.existsSync(SOCK)).toBe(false);
  });

  it('rebinds over a socket path left behind by a crashed run', async () => {
    await adapter.teardown();
    fs.writeFileSync(SOCK, 'stale leftover');

    const fresh = createCliAdapter();
    await fresh.setup(fakeSetup());
    expect(fresh.isConnected()).toBe(true);
    expect(fs.statSync(SOCK).isSocket()).toBe(true);
    await fresh.teardown();
  });

  it('stops inbound lines but keeps the connected terminal available for final delivery', async () => {
    const client = await connect();
    client.send({ text: 'claim terminal slot' });
    await until(() => inboundCalls().length === 1, 'initial inbound');

    await adapter.stopAccepting?.();
    expect(adapter.isConnected()).toBe(false);
    client.send({ text: 'must not enter after stopAccepting' });
    await settle();
    expect(inboundCalls()).toHaveLength(1);

    await adapter.deliver('local', null, { kind: 'chat', content: { text: 'final outbound' } });
    await until(() => client.lines.some((line) => line.includes('final outbound')), 'final outbound delivery');
  });
});

describe('CLI channel plain chat lines', () => {
  it('routes a chat line through onInbound as the local cli platform', async () => {
    const client = await connect();
    client.send({ text: 'hello agent' });

    await until(() => inboundCalls().length === 1, 'onInbound');
    const [platformId, threadId, message] = inboundCalls()[0]!;
    expect(platformId).toBe('local');
    expect(threadId).toBeNull();
    expect(message.kind).toBe('chat');
    expect(message.content).toEqual({ text: 'hello agent', sender: 'cli', senderId: 'cli:local' });
    expect(setup.onInboundEvent).not.toHaveBeenCalled();
  });

  it('splits a chunk holding several lines and buffers a partial trailing line', async () => {
    const client = await connect();
    client.raw(JSON.stringify({ text: 'one' }) + '\n' + JSON.stringify({ text: 'two' }) + '\n{"text":"thr');

    await until(() => inboundCalls().length === 2, 'two framed lines');
    expect(inboundCalls().map((c) => c[2].content.text)).toEqual(['one', 'two']);

    client.raw('ee"}\n');
    await until(() => inboundCalls().length === 3, 'buffered line completion');
    expect(inboundCalls()[2]![2].content.text).toBe('three');
  });

  it('ignores blank, non-JSON, and text-less lines without dropping the connection', async () => {
    const client = await connect();
    client.raw('\n   \nnot json at all\n');
    client.send({ text: '' });
    client.send({ text: 42 });
    client.send({ notText: 'x' });
    client.send({ text: 'still alive' });

    await until(() => inboundCalls().length === 1, 'the one valid line');
    await settle();
    expect(inboundCalls().length).toBe(1);
    expect(inboundCalls()[0]![2].content.text).toBe('still alive');
    expect(client.closed).toBe(false);
  });

  it('keeps serving after onInbound rejects', async () => {
    (setup.onInbound as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('router exploded'));
    const client = await connect();
    client.send({ text: 'first' });
    await until(() => inboundCalls().length === 1, 'failing line');

    client.send({ text: 'second' });
    await until(() => inboundCalls().length === 2, 'line after the failure');
    expect(inboundCalls()[1]![2].content.text).toBe('second');
  });
});

describe('CLI channel routed admin messages', () => {
  const to = { channelType: 'telegram', platformId: 'telegram:-100200', threadId: '7' };

  it('builds an inbound event addressed at the routed channel', async () => {
    const client = await connect();
    client.send({ text: 'probe', to, sender: 'Operator', senderId: 'tg:99' });

    await until(() => eventCalls().length === 1, 'onInboundEvent');
    const [event] = eventCalls()[0]!;
    expect(event.channelType).toBe('telegram');
    expect(event.platformId).toBe('telegram:-100200');
    expect(event.threadId).toBe('7');
    expect(event.replyTo).toBeUndefined();
    expect(JSON.parse(event.message.content)).toEqual({
      text: 'probe',
      sender: 'Operator',
      senderId: 'tg:99',
    });
    expect(setup.onInbound).not.toHaveBeenCalled();
  });

  it('returns the host-created inbound id for a routed admin frame', async () => {
    const client = await connect();
    client.send({ text: 'probe', to });

    await until(() => eventCalls().length === 1, 'onInboundEvent');
    await until(() => client.lines.length === 1, 'routed-frame receipt');
    expect(JSON.parse(client.lines[0]!)).toEqual({ ok: true, inboundMessageId: eventCalls()[0]![0].message.id });
  });

  it('falls back to the cli sender identity when the client omits or mistypes it', async () => {
    const client = await connect();
    client.send({ text: 'probe', to, sender: 5, senderId: { nope: true } });

    await until(() => eventCalls().length === 1, 'onInboundEvent');
    expect(JSON.parse(eventCalls()[0]![0].message.content)).toMatchObject({
      sender: 'cli',
      senderId: 'cli:local',
    });
  });

  it('carries reply_to through as the reply redirect', async () => {
    const client = await connect();
    const replyTo = { channelType: 'cli', platformId: 'local', threadId: null };
    client.send({ text: 'probe', to, reply_to: replyTo });

    await until(() => eventCalls().length === 1, 'onInboundEvent');
    expect(eventCalls()[0]![0].replyTo).toEqual(replyTo);
  });

  it('mints an inject-test capture grant bound to this inbound message id', async () => {
    const client = await connect();
    client.send({ text: 'probe', to, reply_to: testDeliveryCaptureAddress(CAPTURE_TOKEN) });

    await until(() => eventCalls().length === 1, 'onInboundEvent');
    const inboundId = eventCalls()[0]![0].message.id;

    expect(
      authorizeTestDeliveryCapture({
        channelType: CAPTURE_CHANNEL,
        platformId: `inject-test:${CAPTURE_TOKEN}`,
        inReplyTo: inboundId,
      }),
    ).toEqual({ token: CAPTURE_TOKEN });
    expect(
      authorizeTestDeliveryCapture({
        channelType: CAPTURE_CHANNEL,
        platformId: `inject-test:${CAPTURE_TOKEN}`,
        inReplyTo: 'cli-unrelated',
      }),
    ).toBeNull();
  });

  it('grants no capture when the routed message carries no reply_to', async () => {
    const client = await connect();
    client.send({ text: 'probe', to });

    await until(() => eventCalls().length === 1, 'onInboundEvent');
    expect(
      authorizeTestDeliveryCapture({
        channelType: CAPTURE_CHANNEL,
        platformId: `inject-test:${CAPTURE_TOKEN}`,
        inReplyTo: eventCalls()[0]![0].message.id,
      }),
    ).toBeNull();
  });

  it('treats an address missing channelType or platformId as no address at all', async () => {
    const client = await connect();
    client.send({ text: 'a', to: { platformId: 'telegram:-1' } });
    client.send({ text: 'b', to: { channelType: 'telegram' } });
    client.send({ text: 'c', to: 'telegram:-1' });

    await until(() => inboundCalls().length === 3, 'fallback to plain chat');
    expect(setup.onInboundEvent).not.toHaveBeenCalled();
  });

  it('normalizes a non-string threadId to null', async () => {
    const client = await connect();
    client.send({ text: 'probe', to: { channelType: 'telegram', platformId: 'telegram:-1', threadId: 7 } });

    await until(() => eventCalls().length === 1, 'onInboundEvent');
    expect(eventCalls()[0]![0].threadId).toBeNull();
  });

  it('keeps serving after onInboundEvent rejects', async () => {
    (setup.onInboundEvent as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('router exploded'));
    const client = await connect();
    client.send({ text: 'first', to });
    await until(() => eventCalls().length === 1, 'failing routed line');
    await until(() => client.lines.length === 1, 'failed routed-frame receipt');
    expect(JSON.parse(client.lines[0]!)).toEqual({ ok: false, error: 'inbound routing failed' });

    client.send({ text: 'second', to });
    await until(() => eventCalls().length === 2, 'routed line after the failure');
    await until(() => client.lines.length === 2, 'successful routed-frame receipt');
    expect(JSON.parse(client.lines[1]!)).toMatchObject({ ok: true, inboundMessageId: expect.any(String) });
  });
});

describe('CLI channel chat slot', () => {
  it('supersedes an older chat client and delivers to the newest one', async () => {
    const first = await connect();
    first.send({ text: 'from first' });
    await until(() => inboundCalls().length === 1, 'first client claim');

    const second = await connect();
    second.send({ text: 'from second' });
    await until(() => inboundCalls().length === 2, 'second client claim');

    await until(() => first.lines.length === 1, 'supersede notice');
    expect(JSON.parse(first.lines[0]!)).toEqual({ text: '[superseded by a newer client]' });
    await until(() => first.closed, 'first client close');

    await adapter.deliver('local', null, { kind: 'chat', content: { text: 'reply' } });
    await until(() => second.lines.length === 1, 'delivery to the surviving client');
    expect(JSON.parse(second.lines[0]!)).toEqual({ text: 'reply' });
  });

  it('does not evict an active chat client when an admin routes a message', async () => {
    const chat = await connect();
    chat.send({ text: 'hi' });
    await until(() => inboundCalls().length === 1, 'chat claim');

    const admin = await connect();
    admin.send({ text: 'probe', to: { channelType: 'telegram', platformId: 'telegram:-1', threadId: null } });
    await until(() => eventCalls().length === 1, 'routed message');

    await adapter.deliver('local', null, { kind: 'chat', content: { text: 'reply' } });
    await until(() => chat.lines.length === 1, 'delivery still going to the chat client');
    expect(JSON.parse(chat.lines[0]!)).toEqual({ text: 'reply' });
    expect(chat.closed).toBe(false);
    await until(() => admin.lines.length === 1, 'routed-frame receipt');
    expect(JSON.parse(admin.lines[0]!)).toMatchObject({ ok: true, inboundMessageId: expect.any(String) });
  });

  it('releases the slot on disconnect so a later delivery is dropped, not thrown', async () => {
    const chat = await connect();
    chat.send({ text: 'hi' });
    await until(() => inboundCalls().length === 1, 'chat claim');

    chat.socket.destroy();
    await until(() => chat.closed, 'client close');
    await settle();

    await expect(adapter.deliver('local', null, { kind: 'chat', content: { text: 'reply' } })).resolves.toBeUndefined();
  });
});

describe('CLI channel delivery', () => {
  it('no-ops when no terminal is connected', async () => {
    await expect(adapter.deliver('local', null, { kind: 'chat', content: { text: 'reply' } })).resolves.toBeUndefined();
  });

  it('ignores platform ids other than the single local terminal', async () => {
    const client = await connect();
    client.send({ text: 'hi' });
    await until(() => inboundCalls().length === 1, 'chat claim');

    await adapter.deliver('someone-else', null, { kind: 'chat', content: { text: 'reply' } });
    await settle();
    expect(client.lines).toEqual([]);
  });

  it('accepts a bare-string content body and skips rows with no text', async () => {
    const client = await connect();
    client.send({ text: 'hi' });
    await until(() => inboundCalls().length === 1, 'chat claim');

    await adapter.deliver('local', null, { kind: 'chat', content: 'plain string body' });
    await until(() => client.lines.length === 1, 'string body delivery');
    expect(JSON.parse(client.lines[0]!)).toEqual({ text: 'plain string body' });

    await adapter.deliver('local', null, { kind: 'image', content: { url: 'x' } });
    await settle();
    expect(client.lines.length).toBe(1);
  });
});
