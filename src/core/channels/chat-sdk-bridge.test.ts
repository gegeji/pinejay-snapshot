import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TelegramAdapter } from '@chat-adapter/telegram';
import type { Adapter, Chat } from 'chat';

const capturedChat = vi.hoisted(() => ({ chat: null as unknown }));

vi.mock('../../shared/host-ops/webhook-server.js', () => ({
  registerWebhookAdapter: (chat: unknown) => {
    capturedChat.chat = chat;
  },
  unregisterWebhookRoute: () => {},
}));

import { closeDb } from '../../shared/db/index.js';
import { createPendingApproval } from '../../shared/db/sessions.js';
import { log } from '../../shared/log.js';
import type { ChannelSetup } from '../../shared/channels/adapter.js';
import {
  buildSlashCommandInbound,
  createChatSdkBridge,
  enrichChatSdkAttachment,
  encodeAskQuestionOptionSuffix,
  resolveAskQuestionOption,
  serializeChatSdkMessageForInbound,
  splitForLimit,
  UNSUBSCRIBED_MESSAGE_PATTERN,
  type CommandContext,
} from './chat-sdk-bridge.js';
import { gateCommand, parseHostCommand } from '../../shared/host-ops/command-gate.js';
import { telegramCommandContext } from './telegram.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function stubAdapter(partial: Partial<Adapter>): Adapter {
  return { name: 'stub', ...partial } as unknown as Adapter;
}

describe('splitForLimit', () => {
  it('returns a single chunk when text fits', () => {
    expect(splitForLimit('short text', 100)).toEqual(['short text']);
  });

  it('splits on paragraph boundaries when available', () => {
    const text = 'para one line one\npara one line two\n\npara two line one\npara two line two';
    const chunks = splitForLimit(text, 40);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(40);
  });

  it('falls back to line boundaries when no paragraph fits', () => {
    const text = 'alpha\nbravo\ncharlie\ndelta\necho\nfoxtrot';
    const chunks = splitForLimit(text, 15);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(15);
  });

  it('hard-cuts when no whitespace is available', () => {
    const text = 'a'.repeat(100);
    const chunks = splitForLimit(text, 30);
    expect(chunks.length).toBe(Math.ceil(100 / 30));
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(30);
    expect(chunks.join('')).toBe(text);
  });
});

describe('enrichChatSdkAttachment', () => {
  it('marks fetched attachment data as available', async () => {
    const attachment = await enrichChatSdkAttachment({
      type: 'image',
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      size: 3,
      fetchData: async () => Buffer.from('abc'),
    });

    expect(attachment).toMatchObject({
      type: 'image',
      status: 'available',
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      size: 3,
      data: Buffer.from('abc').toString('base64'),
    });
  });

  it('marks failed attachment fetches as unavailable with a reason', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const attachment = await enrichChatSdkAttachment({
      type: 'image',
      fetchData: async () => {
        throw new Error('network timed out');
      },
    });

    expect(attachment).toMatchObject({
      type: 'image',
      status: 'unavailable',
      reason: 'network timed out',
    });
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('marks attachments without fetchData as explicitly unavailable', async () => {
    const attachment = await enrichChatSdkAttachment({
      type: 'file',
      name: 'report.pdf',
    });

    expect(attachment).toMatchObject({
      type: 'file',
      status: 'unavailable',
      name: 'report.pdf',
      reason: 'attachment data fetch unavailable',
    });
  });
});

describe('serializeChatSdkMessageForInbound', () => {
  it('serializes enriched attachment state into the inbound content payload', async () => {
    const serialized = await serializeChatSdkMessageForInbound({
      attachments: [
        {
          type: 'image',
          name: 'photo.jpg',
          fetchData: async () => Buffer.from('abc'),
        },
      ],
      toJSON: () => ({
        id: 'm-1',
        text: 'hello',
        raw: { noisy: true },
      }),
    });

    expect(serialized.attachments).toEqual([
      expect.objectContaining({
        type: 'image',
        status: 'available',
        data: Buffer.from('abc').toString('base64'),
      }),
    ]);
  });

  it('preserves attachment urls when serialized attachments are enriched', async () => {
    const serialized = await serializeChatSdkMessageForInbound({
      attachments: [
        {
          type: 'image',
          url: 'https://example.test/p.jpg',
        },
      ],
      toJSON: () => ({
        id: 'm-2',
        text: 'hello',
        attachments: [{ type: 'image', url: 'https://old.example.test/p.jpg' }],
      }),
    });

    expect(serialized.attachments).toEqual([
      expect.objectContaining({
        type: 'image',
        url: 'https://example.test/p.jpg',
        status: 'unavailable',
        reason: 'attachment data fetch unavailable',
      }),
    ]);
  });
});

describe('buildSlashCommandInbound', () => {
  const ctx: CommandContext = {
    channelId: 'telegram:-100',
    threadId: 'telegram:-100:9',
    messageId: '-100:42',
    dateSent: new Date('2026-06-25T06:55:49.000Z'),
  };
  const user = { userId: '1000000001', userName: 'example_user', fullName: 'Example User', isBot: false, isMe: false };
  const adapter = stubAdapter({});

  it('reconstructs the bare command text and projects the sender for the gate', async () => {
    const inbound = await buildSlashCommandInbound({ adapter, command: '/clear', text: '', user, raw: {} }, ctx);
    expect(inbound).toMatchObject({ id: '-100:42', kind: 'chat-sdk', isMention: true });
    const content = inbound.content as Record<string, unknown>;
    expect(content.text).toBe('/clear');
    expect(content.threadId).toBe('telegram:-100:9');
    expect(content.senderId).toBe('1000000001');
    expect(content.senderName).toBe('Example User');
  });

  it('re-joins command and arguments into the original text', async () => {
    const inbound = await buildSlashCommandInbound(
      { adapter, command: '/compact', text: 'last 10 turns', user, raw: {} },
      ctx,
    );
    expect((inbound.content as Record<string, unknown>).text).toBe('/compact last 10 turns');
  });

  it('restores a hyphenated command that the platform split at the hyphen', async () => {
    const inbound = await buildSlashCommandInbound(
      { adapter, command: '/use', text: '-runtime claude', user, raw: {} },
      { ...ctx, sourceText: '/use-runtime claude' },
    );
    expect((inbound.content as Record<string, unknown>).text).toBe('/use-runtime claude');
  });

  it('keeps the space the sender typed before a dash argument', async () => {
    const inbound = await buildSlashCommandInbound(
      { adapter, command: '/read', text: '-epub 拆解', user, raw: {} },
      { ...ctx, sourceText: '/read -epub 拆解' },
    );
    expect((inbound.content as Record<string, unknown>).text).toBe('/read -epub 拆解');
  });

  it('joins arguments normally when the adapter removed a bot suffix', async () => {
    const inbound = await buildSlashCommandInbound(
      { adapter, command: '/compact', text: 'last 10', user, raw: {} },
      { ...ctx, sourceText: '/compact@example_bot last 10' },
    );
    expect((inbound.content as Record<string, unknown>).text).toBe('/compact last 10');
  });

  it('preserves and downloads a cached EPUB attached to the command caption', async () => {
    const epub = Buffer.from('epub-bytes');
    const fetchMessage = vi.fn().mockResolvedValue({
      attachments: [
        {
          type: 'file',
          name: 'TheEconomist.2026.07.25.epub',
          mimeType: 'application/epub+zip',
          size: epub.length,
          fetchData: async () => epub,
        },
      ],
    });
    const inbound = await buildSlashCommandInbound(
      { adapter: stubAdapter({ fetchMessage }), command: '/read', text: '-epub 拆解', user, raw: {} },
      ctx,
    );

    expect(fetchMessage).toHaveBeenCalledWith(ctx.threadId, ctx.messageId);
    expect((inbound.content as Record<string, unknown>).attachments).toEqual([
      expect.objectContaining({
        type: 'file',
        status: 'available',
        name: 'TheEconomist.2026.07.25.epub',
        mimeType: 'application/epub+zip',
        size: epub.length,
        data: epub.toString('base64'),
      }),
    ]);
  });

  it('degrades to a text-only command when the adapter cache has no message', async () => {
    const inbound = await buildSlashCommandInbound(
      {
        adapter: stubAdapter({ fetchMessage: vi.fn().mockResolvedValue(null) }),
        command: '/clear',
        text: '',
        user,
        raw: {},
      },
      ctx,
    );

    expect((inbound.content as Record<string, unknown>).attachments).toEqual([]);
  });

  it('logs and degrades to text-only when adapter cache recovery fails', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const inbound = await buildSlashCommandInbound(
      {
        adapter: stubAdapter({ fetchMessage: vi.fn().mockRejectedValue(new Error('cache unavailable')) }),
        command: '/clear',
        text: '',
        user,
        raw: {},
      },
      ctx,
    );

    expect((inbound.content as Record<string, unknown>).attachments).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'Failed to recover slash-command attachments from adapter cache',
      expect.objectContaining({ adapter: 'stub', messageId: ctx.messageId }),
    );
    warn.mockRestore();
  });
});

describe('enrichChatSdkAttachment: synthesize name when missing', () => {
  it('synthesizes image.<ext> when name missing and mimeType known', async () => {
    const out = await enrichChatSdkAttachment({
      type: 'image',
      mimeType: 'image/jpeg',
      fetchData: async () => Buffer.from('hello'),
    });
    expect(out.name).toBe('image.jpg');
    expect(out.status).toBe('available');
  });

  it('keeps explicit name unchanged', async () => {
    const out = await enrichChatSdkAttachment({
      type: 'image',
      name: 'cat.png',
      mimeType: 'image/png',
      fetchData: async () => Buffer.from('hello'),
    });
    expect(out.name).toBe('cat.png');
  });

  it('leaves name undefined when neither name nor known mime present', async () => {
    const out = await enrichChatSdkAttachment({
      type: 'file',
      mimeType: 'application/x-unknown',
      fetchData: async () => Buffer.from('hello'),
    });
    expect(out.name).toBeUndefined();
  });

  it('uses video. prefix for video type', async () => {
    const out = await enrichChatSdkAttachment({
      type: 'video',
      mimeType: 'video/mp4',
      fetchData: async () => Buffer.from('hello'),
    });
    expect(out.name).toBe('video.mp4');
  });
});

describe('createChatSdkBridge', () => {
  it('matches empty-text attachment events in unsubscribed threads', () => {
    expect(UNSUBSCRIBED_MESSAGE_PATTERN.test('')).toBe(true);
    expect(UNSUBSCRIBED_MESSAGE_PATTERN.test('plain text')).toBe(true);
  });

  it('omits openDM when the underlying Chat SDK adapter has none', () => {
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({}),
      supportsThreads: false,
    });
    expect(bridge.openDM).toBeUndefined();
  });

  it('exposes openDM when the underlying adapter has one, and delegates directly', async () => {
    const openDMCalls: string[] = [];
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        openDM: async (userId: string) => {
          openDMCalls.push(userId);
          return `thread::${userId}`;
        },
        channelIdFromThreadId: (threadId: string) => `stub:${threadId.replace(/^thread::/, '')}`,
      }),
      supportsThreads: false,
    });
    expect(bridge.openDM).toBeDefined();
    const platformId = await bridge.openDM!('user-42');
    expect(openDMCalls).toEqual(['user-42']);
    expect(platformId).toBe('stub:user-42');
  });

  it('exposes subscribe (lets the router initiate thread subscription on mention-sticky engage)', () => {
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({}),
      supportsThreads: true,
    });
    expect(typeof bridge.subscribe).toBe('function');
  });
});

describe('createChatSdkBridge deliver() — ask_question Telegram callback-data budget', () => {
  it('keeps button ids short and independent of option value length, even for long labels', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let capturedCard: any;
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        postMessage: (async (_tid: string, message: any) => {
          capturedCard = message.card;
          return { id: 'msg-1' };
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as any,
      }),
      supportsThreads: false,
    });

    const questionId = 'msg-1782370549123-ab12cd34';
    const longValue = 'a much longer option label that used to blow the budget';

    await bridge.deliver('stub:1', null, {
      kind: 'ask_question',
      content: {
        type: 'ask_question',
        questionId,
        title: 'Continue?',
        question: 'Proceed with the plan?',
        options: [{ label: 'Yes' }, { label: longValue, value: longValue }],
      },
    });

    const buttons = capturedCard.children.find((c: { type: string }) => c.type === 'actions').children as Array<{
      id: string;
    }>;
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.id).not.toContain(longValue);
      expect(Buffer.byteLength(`chat:${JSON.stringify({ a: button.id })}`, 'utf8')).toBeLessThanOrEqual(64);
    }
    expect(buttons[0].id).toBe(`ncq:${questionId}:Yes`);
    expect(buttons[1].id).toBe(`ncq:${questionId}:#1`);
  });
});

describe('ask_question click resolution when the persisted option order differs', () => {
  const questionId = 'b7x9k2q';
  const renderedOrder = [
    { label: 'Book / reading', selectedLabel: 'Switched to Book / reading QA', value: 'qb' },
    { label: 'General QA', selectedLabel: 'Switched to General QA', value: 'qg' },
    { label: 'Unbind topic', selectedLabel: 'Topic unbound', value: 'u' },
    { label: 'Cancel', selectedLabel: 'No changes made', value: 'x' },
  ];
  const persisted = {
    title: 'Manage topic type',
    options: [renderedOrder[0], renderedOrder[1], renderedOrder[3], renderedOrder[2]],
  };

  it('resolves each rendered button to its own option, not to the option at that position', () => {
    for (const [index, option] of renderedOrder.entries()) {
      const suffix = encodeAskQuestionOptionSuffix(questionId, option.value, index);
      expect(resolveAskQuestionOption(persisted, suffix)).toEqual({
        value: option.value,
        selectedLabel: option.selectedLabel,
      });
    }
  });
});

describe('resolveAskQuestionOption', () => {
  const render = {
    title: 'Continue?',
    options: [
      { label: 'Yes', selectedLabel: 'Yes ✓', value: 'yes' },
      {
        label: 'No, thanks — this is a much longer option label',
        selectedLabel: 'Declined',
        value: 'no-thanks-a-much-longer-value',
      },
    ],
  };

  it('resolves an index back to the persisted option value and selectedLabel', () => {
    expect(resolveAskQuestionOption(render, '0')).toEqual({ value: 'yes', selectedLabel: 'Yes ✓' });
    expect(resolveAskQuestionOption(render, '1')).toEqual({
      value: 'no-thanks-a-much-longer-value',
      selectedLabel: 'Declined',
    });
  });

  it('falls back to treating the encoded suffix as the value when the render row is already gone', () => {
    expect(resolveAskQuestionOption(undefined, '0')).toEqual({ value: '0', selectedLabel: '0' });
  });

  it('falls back when the index is out of range against the persisted options', () => {
    expect(resolveAskQuestionOption(render, '5')).toEqual({ value: '5', selectedLabel: '5' });
  });
});

describe('createChatSdkBridge deliver() — plain text passthrough', () => {
  it('passes structural markdown to postMessage unchanged and returns the platform id', async () => {
    const plainCalls: unknown[] = [];
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        postMessage: async (threadId, message) => {
          plainCalls.push(message);
          return { id: 'stub-id', raw: undefined, threadId };
        },
      }),
      supportsThreads: true,
    });

    const id = await bridge.deliver('stub:C1', null, { kind: 'text', content: { markdown: '# Title\n\n- item' } });

    expect(plainCalls).toEqual([{ markdown: '# Title\n\n- item' }]);
    expect(id).toBe('stub-id');
  });

  it('attaches files to the first chunk only when the reply is split', async () => {
    const plainCalls: Array<{ markdown: string; files?: unknown[] }> = [];
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        postMessage: async (threadId, message) => {
          plainCalls.push(message as { markdown: string; files?: unknown[] });
          return { id: `stub-${plainCalls.length}`, raw: undefined, threadId };
        },
      }),
      supportsThreads: true,
      maxTextLength: 12,
    });

    const id = await bridge.deliver('stub:C1', null, {
      kind: 'text',
      content: { markdown: 'first part\nsecond part' },
      files: [{ data: Buffer.from('x'), filename: 'a.txt' }],
    });

    expect(plainCalls.length).toBeGreaterThan(1);
    expect(plainCalls[0].files).toHaveLength(1);
    expect(plainCalls.slice(1).every((call) => call.files === undefined)).toBe(true);
    expect(id).toBe('stub-1');
  });
});

describe('createChatSdkBridge.deliver() — terminal approval card retention', () => {
  it('retains the approval body and replaces buttons with a muted resolution', async () => {
    const edits: Array<{ threadId: string; message: unknown }> = [];
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        editMessage: async (threadId, _messageId, message) => {
          edits.push({ threadId, message });
          return { id: 'msg-1', threadId, raw: {} };
        },
      }),
      supportsThreads: false,
    });

    await bridge.deliver('stub:C1', null, {
      kind: 'chat-sdk',
      content: {
        operation: 'edit',
        messageId: 'msg-1',
        text: 'Credentials Request\n\n*Agent:* Andy\n*Action:* Send email\n\n⏱️ Timed out — no response',
        terminalCard: {
          title: 'Credentials Request',
          question: '*Agent:* Andy\n*Action:* Send email',
          resolution: '⏱️ Timed out — no response',
        },
      },
    });

    expect(edits).toHaveLength(1);
    const edited = edits[0].message as {
      card: { title: string; children: Array<{ type: string; content?: string; style?: string }> };
    };
    expect(edited.card.title).toBe('Credentials Request');
    expect(edited.card.children).toEqual([
      { type: 'text', content: '*Agent:* Andy\n*Action:* Send email' },
      { type: 'text', content: '⏱️ Timed out — no response', style: 'muted' },
    ]);
    expect(edited.card.children.some((child) => child.type === 'actions')).toBe(false);
  });

  it('falls back to a plain markdown edit when no terminalCard is supplied', async () => {
    const edits: Array<{ threadId: string; message: unknown }> = [];
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        editMessage: async (threadId, _messageId, message) => {
          edits.push({ threadId, message });
          return { id: 'msg-1', threadId, raw: {} };
        },
      }),
      supportsThreads: false,
    });

    await bridge.deliver('stub:C1', null, {
      kind: 'chat-sdk',
      content: { operation: 'edit', messageId: 'msg-1', markdown: 'Question\n\nApproved' },
    });

    expect(edits).toEqual([{ threadId: 'stub:C1', message: { markdown: 'Question\n\nApproved' } }]);
  });
});

describe('createChatSdkBridge.deliver() — delete', () => {
  it('deletes the message', async () => {
    const calls: string[] = [];
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        deleteMessage: async (threadId, messageId) => {
          calls.push(`delete ${threadId} ${messageId}`);
        },
      }),
      supportsThreads: false,
    });

    await bridge.deliver('stub:C1', null, {
      kind: 'chat',
      content: { operation: 'delete', messageId: 'msg-1', text: 'Replaced' },
    });

    expect(calls).toEqual(['delete stub:C1 msg-1']);
  });

  it('edits to the given text when the platform refuses the deletion', async () => {
    const edits: unknown[] = [];
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        deleteMessage: async () => {
          throw new Error("message can't be deleted");
        },
        editMessage: async (threadId, _messageId, message) => {
          edits.push(message);
          return { id: 'msg-1', threadId, raw: {} };
        },
      }),
      supportsThreads: false,
    });

    await bridge.deliver('stub:C1', null, {
      kind: 'chat',
      content: { operation: 'delete', messageId: 'msg-1', text: 'Replaced' },
    });

    expect(edits).toEqual([{ markdown: 'Replaced' }]);
  });

  it('leaves a rate-limited deletion to the retry instead of editing', async () => {
    const edits: unknown[] = [];
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        deleteMessage: async () => {
          throw Object.assign(new Error('Too Many Requests'), { name: 'AdapterRateLimitError' });
        },
        editMessage: async (threadId, _messageId, message) => {
          edits.push(message);
          return { id: 'msg-1', threadId, raw: {} };
        },
      }),
      supportsThreads: false,
    });

    await expect(
      bridge.deliver('stub:C1', null, {
        kind: 'chat',
        content: { operation: 'delete', messageId: 'msg-1', text: 'Replaced' },
      }),
    ).rejects.toThrow('Too Many Requests');
    expect(edits).toEqual([]);
  });

  it('takes a message that is already gone as deleted', async () => {
    const edits: unknown[] = [];
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        deleteMessage: async () => {
          throw new Error('Bad Request: message to delete not found');
        },
        editMessage: async (threadId, _messageId, message) => {
          edits.push(message);
          return { id: 'msg-1', threadId, raw: {} };
        },
      }),
      supportsThreads: false,
    });

    await bridge.deliver('stub:C1', null, {
      kind: 'chat',
      content: { operation: 'delete', messageId: 'msg-1', text: 'Replaced' },
    });
    expect(edits).toEqual([]);
  });

  it('reports a refused deletion that has no replacement text', async () => {
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        deleteMessage: async () => {
          throw new Error("message can't be deleted");
        },
      }),
      supportsThreads: false,
    });

    await expect(
      bridge.deliver('stub:C1', null, { kind: 'chat', content: { operation: 'delete', messageId: 'msg-1' } }),
    ).rejects.toThrow("can't be deleted");
  });
});

describe('createChatSdkBridge — approval-card terminal state on click (onAction)', () => {
  interface CapturedEdit {
    threadId: string;
    messageId: string;
    message: { card: { title: string; children: Array<{ type: string; content?: string; style?: string }> } };
  }

  function makeAdapter(edits: CapturedEdit[]): Adapter {
    return {
      name: 'stub',
      initialize: async () => {},
      channelIdFromThreadId: (threadId: string) => `stub:${threadId}`,
      editMessage: async (threadId: string, messageId: string, message: unknown) => {
        edits.push({ threadId, messageId, message: message as CapturedEdit['message'] });
      },
    } as unknown as Adapter;
  }

  async function fireAction(
    user: Record<string, unknown>,
    selectedOption = 'approve',
  ): Promise<{ edits: CapturedEdit[]; actions: string[] }> {
    const edits: CapturedEdit[] = [];
    const actions: string[] = [];
    const adapter = makeAdapter(edits);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: false });

    await bridge.setup({
      onInbound: async () => {},
      onInboundEvent: async () => {},
      onMetadata: () => {},
      onAction: (questionId: string, selected: string, userId: string) => {
        actions.push(`${questionId}:${selected}:${userId}`);
        return 'acknowledge';
      },
    } as ChannelSetup);

    const chat = capturedChat.chat as Chat;
    expect(chat).toBeTruthy();
    await chat.processAction(
      {
        actionId: `ncq:q-1:${selectedOption}`,
        adapter,
        messageId: 'msg-1',
        raw: {},
        threadId: 'T-1',
        user: user as never,
        value: selectedOption,
      },
      undefined,
    );
    return { edits, actions };
  }

  beforeEach(() => {
    capturedChat.chat = null;
    initMigratedTestDb();
    createPendingApproval({
      approval_id: 'q-1',
      session_id: null,
      request_id: 'q-1',
      action: 'test_action',
      payload: '{}',
      created_at: new Date().toISOString(),
      title: 'Approval needed',
      question: 'Keep these full request details.',
      options_json: JSON.stringify([
        { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve' },
        { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject' },
      ]),
    });
  });

  afterEach(() => {
    closeDb();
  });

  it('retains the body, removes actions, and shows the acting user', async () => {
    const { edits, actions } = await fireAction({ userId: 'U1', userName: 'gavriel', fullName: 'Gavriel C' });

    expect(edits).toHaveLength(1);
    expect(edits[0].threadId).toBe('T-1');
    expect(edits[0].messageId).toBe('msg-1');
    expect(edits[0].message.card.children).toEqual([
      { type: 'text', content: 'Keep these full request details.' },
      { type: 'text', content: '✅ Approved by gavriel', style: 'muted' },
    ]);
    expect(edits[0].message.card.children.some((child) => child.type === 'actions')).toBe(false);
    expect(actions).toEqual(['q-1:approve:U1']);
  });

  it('falls back to fullName when userName is missing', async () => {
    const { edits } = await fireAction({ userId: 'U2', fullName: 'Gavriel C' });

    expect(edits).toHaveLength(1);
    expect(edits[0].message.card.children.at(-1)?.content).toBe('✅ Approved by Gavriel C');
  });

  it('renders a rejected decision with the actor and the original body', async () => {
    const { edits, actions } = await fireAction({ userId: 'U4', userName: 'daniel' }, 'reject');

    expect(edits[0].message.card.children).toEqual([
      { type: 'text', content: 'Keep these full request details.' },
      { type: 'text', content: '❌ Rejected by daniel', style: 'muted' },
    ]);
    expect(actions).toEqual(['q-1:reject:U4']);
  });

  it('omits the byline when the actor has no name', async () => {
    const { edits } = await fireAction({ userId: 'U3' });

    expect(edits).toHaveLength(1);
    expect(edits[0].message.card.children.at(-1)).toEqual({
      type: 'text',
      content: '✅ Approved',
      style: 'muted',
    });
  });
});

describe('Telegram commands through the real adapter parser', () => {
  const user = { userId: '1000000001', userName: 'example_user', fullName: 'Example User', isBot: false, isMe: false };

  async function arrivingText(source: string): Promise<string> {
    const adapter = Object.create(TelegramAdapter.prototype) as TelegramAdapter;
    Object.defineProperty(adapter, 'userName', { value: 'example_bot' });
    Object.defineProperty(adapter, 'fetchMessage', { value: undefined });
    const entityLength = /^\/[A-Za-z0-9_]+(?:@[A-Za-z0-9_]+)?/.exec(source)![0].length;
    const raw = {
      message_id: 11,
      date: 1782370549,
      chat: { id: -100, type: 'supergroup' },
      text: source,
      entities: [{ type: 'bot_command', offset: 0, length: entityLength }],
    };
    const parsed = (
      adapter as unknown as { parseSlashCommand(m: unknown): { command: string; text: string } }
    ).parseSlashCommand(raw);
    const inbound = await buildSlashCommandInbound(
      { adapter: adapter as never, command: parsed.command, text: parsed.text, user, raw },
      telegramCommandContext(raw)!,
    );
    return (inbound.content as Record<string, string>).text;
  }

  it.each(['/use_runtime claude', '/use-runtime claude', '/read_epub x.epub', '/read-epub x.epub', '/clear-cache'])(
    'delivers %j exactly as typed',
    async (source) => {
      expect(await arrivingText(source)).toBe(source);
    },
  );

  it('keeps a typed space before a dash argument', async () => {
    expect(await arrivingText('/read -epub x')).toBe('/read -epub x');
  });

  it('removes only the bot suffix the adapter strips', async () => {
    expect(await arrivingText('/use_runtime@example_bot claude')).toBe('/use_runtime claude');
  });

  it('reaches the command gate as a filtered command for /remote-control', async () => {
    expect(gateCommand(await arrivingText('/remote-control'), null, 'ag-test')).toEqual({
      action: 'filter',
      command: '/remote-control',
    });
  });

  it('does not let /clear-cache pass for /clear', async () => {
    const gated = gateCommand(await arrivingText('/clear-cache'), null, 'ag-test');
    expect(gated).toEqual({ action: 'pass' });
    expect(parseHostCommand(await arrivingText('/clear-cache'))?.command).toBe('/clear-cache');
  });
});
