import http from 'http';

import {
  Chat,
  Card,
  CardText,
  Actions,
  Button,
  LinkButton,
  type ActionEvent,
  type Adapter,
  type CardChild,
  type LinkButtonElement,
  type ConcurrencyStrategy,
  type Message as ChatMessage,
  type SlashCommandEvent,
} from 'chat';
import { log } from '../../shared/log.js';
import { SqliteStateAdapter } from '../../shared/state-sqlite.js';
import { registerWebhookAdapter, unregisterWebhookRoute } from '../../shared/host-ops/webhook-server.js';
import { getAskQuestionRender } from '../../shared/db/sessions.js';
import { normalizeOptions, type NormalizedOption } from '../../shared/channels/ask-question.js';
import type {
  ChannelAdapter,
  ChannelSetup,
  InboundMessage,
  PlatformCallPart,
  PlatformCallReceiptController,
} from '../../shared/channels/adapter.js';
import { nextDelayMs } from '../../shared/util/backoff.js';
import { extensionForMime } from '../../shared/util/mime-extension.js';
import { splitForLimit } from '../../shared/channels/text-split.js';

export { splitForLimit } from '../../shared/channels/text-split.js';

function sendPlatformCallWithReceipt(
  controller: PlatformCallReceiptController | undefined,
  part: PlatformCallPart,
  call: () => Promise<string | undefined>,
): Promise<string | undefined> {
  return controller ? controller.send(part, call) : call();
}

interface GatewayAdapter extends Adapter {
  startGatewayListener?(
    options: { waitUntil?: (task: Promise<unknown>) => void },
    durationMs?: number,
    abortSignal?: AbortSignal,
    webhookUrl?: string,
  ): Promise<Response>;
}

export interface ReplyContext {
  id?: string;
  text: string;
  sender: string;
}

export type ReplyContextExtractor = (raw: unknown) => ReplyContext | null;

export type TopicContextExtractor = (raw: unknown) => string | null;

export interface CommandContext {
  channelId: string;
  threadId: string;
  messageId: string;
  dateSent: Date;
  /**
   * The message text exactly as the platform delivered it, when it has one. A
   * platform may end the command token early: Telegram's `bot_command` entity
   * stops at the first character outside `[a-zA-Z0-9_]`, so `/use-runtime x`
   * arrives as command `/use` and text `-runtime x`.
   */
  sourceText?: string;
}

export type CommandContextExtractor = (event: SlashCommandEvent) => CommandContext | null;

export interface ChatSdkBridgeConfig {
  adapter: Adapter;
  concurrency?: ConcurrencyStrategy;
  botToken?: string;
  extractReplyContext?: ReplyContextExtractor;
  extractTopicContext?: TopicContextExtractor;
  extractCommandContext?: CommandContextExtractor;
  supportsThreads: boolean;
  transformOutboundText?: (text: string) => string;
  maxTextLength?: number;
  onUnhandledAction?: (event: ActionEvent) => void | Promise<void>;
}

export interface ChatSdkAttachmentLike {
  type?: string;
  name?: string;
  url?: string;
  mimeType?: string;
  size?: number;
  width?: unknown;
  height?: unknown;
  fetchData?: () => Promise<ArrayBuffer | Buffer>;
}

export interface ChatSdkMessageForInboundLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  toJSON: () => Record<string, any>;
  attachments?: ChatSdkAttachmentLike[];
  raw?: unknown;
}

function chatSdkAttachmentMetadata(att: ChatSdkAttachmentLike): Record<string, unknown> {
  let name = att.name;
  if (!name) {
    const ext = extensionForMime(att.mimeType);
    if (ext) {
      const prefix =
        att.type === 'image' ? 'image' : att.type === 'video' ? 'video' : att.type === 'audio' ? 'audio' : 'file';
      name = `${prefix}${ext}`;
    }
  }
  return {
    type: att.type,
    status: 'pending',
    name,
    url: att.url,
    mimeType: att.mimeType,
    size: att.size,
    width: att.width,
    height: att.height,
  };
}

export async function enrichChatSdkAttachment(att: ChatSdkAttachmentLike): Promise<Record<string, unknown>> {
  const entry: Record<string, unknown> = {
    ...chatSdkAttachmentMetadata(att),
    status: 'unavailable',
  };

  if (att.fetchData) {
    try {
      const data = await att.fetchData();
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
      entry.status = 'available';
      entry.data = buffer.toString('base64');
    } catch (err) {
      entry.reason = err instanceof Error ? err.message : String(err);
      log.warn('Failed to download attachment', { type: att.type, err });
    }
  } else {
    entry.reason = 'attachment data fetch unavailable';
  }

  return entry;
}

function questionLinkButton(raw: unknown): LinkButtonElement[] {
  if (!raw || typeof raw !== 'object') return [];
  const { label, url } = raw as { label?: unknown; url?: unknown };
  if (typeof label !== 'string' || !label || typeof url !== 'string' || !/^https:\/\//.test(url)) return [];
  return [LinkButton({ url, label })];
}

export function serializeChatSdkMessageReceipt(
  message: ChatSdkMessageForInboundLike,
  extractReplyContext?: ReplyContextExtractor,
  extractTopicContext?: TopicContextExtractor,
): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const serialized = message.toJSON() as Record<string, any>;

  if (message.attachments && message.attachments.length > 0) {
    serialized.attachments = message.attachments.map(chatSdkAttachmentMetadata);
  }

  if (extractReplyContext && message.raw) {
    const replyTo = extractReplyContext(message.raw);
    if (replyTo) serialized.replyTo = replyTo;
  }

  if (extractTopicContext && message.raw) {
    const topicName = extractTopicContext(message.raw);
    if (topicName) serialized.topicName = topicName;
  }

  const author = serialized.author as { userId?: string; fullName?: string; userName?: string } | undefined;
  if (author) {
    const name = author.fullName ?? author.userName;
    serialized.senderId = author.userId;
    serialized.sender = name;
    serialized.senderName = name;
  }

  serialized.raw = undefined;

  return serialized;
}

export async function serializeChatSdkMessageForInbound(
  message: ChatSdkMessageForInboundLike,
  extractReplyContext?: ReplyContextExtractor,
  extractTopicContext?: TopicContextExtractor,
): Promise<Record<string, unknown>> {
  const serialized = serializeChatSdkMessageReceipt(message, extractReplyContext, extractTopicContext);

  if (message.attachments && message.attachments.length > 0) {
    serialized.attachments = await Promise.all(message.attachments.map((att) => enrichChatSdkAttachment(att)));
  }

  return serialized;
}

function slashCommandMessageLike(
  event: Pick<SlashCommandEvent, 'adapter' | 'command' | 'text' | 'user' | 'raw'>,
  ctx: CommandContext,
  attachments: ChatSdkAttachmentLike[],
): ChatSdkMessageForInboundLike {
  const unsplit = `${event.command}${event.text}`;
  const text = !event.text ? event.command : ctx.sourceText === unsplit ? unsplit : `${event.command} ${event.text}`;
  const iso = ctx.dateSent.toISOString();
  return {
    raw: event.raw,
    attachments,
    toJSON: () => ({
      _type: 'chat:Message',
      id: ctx.messageId,
      threadId: ctx.threadId,
      text,
      author: event.user,
      metadata: { dateSent: iso, edited: false },
      attachments: [],
      isMention: true,
    }),
  };
}

export function buildSlashCommandReceipt(
  event: Pick<SlashCommandEvent, 'adapter' | 'command' | 'text' | 'user' | 'raw'>,
  ctx: CommandContext,
  extractReplyContext?: ReplyContextExtractor,
): InboundMessage {
  const content = serializeChatSdkMessageReceipt(slashCommandMessageLike(event, ctx, []), extractReplyContext);
  return {
    id: ctx.messageId,
    kind: 'chat-sdk',
    content,
    timestamp: ctx.dateSent.toISOString(),
    isMention: true,
  };
}

export async function buildSlashCommandInbound(
  event: Pick<SlashCommandEvent, 'adapter' | 'command' | 'text' | 'user' | 'raw'>,
  ctx: CommandContext,
  extractReplyContext?: ReplyContextExtractor,
): Promise<InboundMessage> {
  let attachments: ChatSdkAttachmentLike[] = [];
  if (event.adapter.fetchMessage) {
    try {
      // The Telegram adapter parses and caches the complete Message before it
      // dispatches the exclusive slash-command event. Reuse that public cache
      // contract so a document captioned `/read …` keeps the same authenticated
      // download closure as an ordinary inbound instead of duplicating Bot API
      // file handling here.
      const cachedMessage = await event.adapter.fetchMessage(ctx.threadId, ctx.messageId);
      attachments = cachedMessage?.attachments ?? [];
    } catch (err) {
      log.warn('Failed to recover slash-command attachments from adapter cache', {
        adapter: event.adapter.name,
        messageId: ctx.messageId,
        err,
      });
    }
  }
  const serialized = await serializeChatSdkMessageForInbound(
    slashCommandMessageLike(event, ctx, attachments),
    extractReplyContext,
  );
  return {
    id: ctx.messageId,
    kind: 'chat-sdk',
    content: serialized,
    timestamp: ctx.dateSent.toISOString(),
    isMention: true,
  };
}

// Telegram's hard cap on callback_data, and the exact envelope
// @chat-adapter/telegram wraps a Button around it: `chat:` + JSON of
// `{a: <button id>}` (no `v`, because these buttons carry no separate value).
// Mirrored here so the encoder can decide, per option, whether the real value
// still fits on the wire instead of guessing at a budget.
const TELEGRAM_CALLBACK_DATA_LIMIT_BYTES = 64;

function callbackDataBytes(actionId: string): number {
  return Buffer.byteLength(`chat:${JSON.stringify({ a: actionId })}`, 'utf8');
}

const ASK_QUESTION_POSITION_MARKER = '#';

export function encodeAskQuestionOptionSuffix(questionId: string, value: string, index: number): string {
  const inline = `ncq:${questionId}:${value}`;
  const fitsOnTheWire = callbackDataBytes(inline) <= TELEGRAM_CALLBACK_DATA_LIMIT_BYTES;
  if (fitsOnTheWire && !value.startsWith(ASK_QUESTION_POSITION_MARKER)) return value;
  return `${ASK_QUESTION_POSITION_MARKER}${index}`;
}

export function resolveAskQuestionOption(
  render: { title: string; options: NormalizedOption[] } | undefined,
  encoded: string,
): { value: string; selectedLabel: string } {
  const byPosition = (raw: string): NormalizedOption | undefined => {
    const index = Number(raw);
    return render && raw !== '' && Number.isInteger(index) ? render.options[index] : undefined;
  };
  const matched = encoded.startsWith(ASK_QUESTION_POSITION_MARKER)
    ? byPosition(encoded.slice(ASK_QUESTION_POSITION_MARKER.length))
    : (render?.options.find((o) => o.value === encoded) ?? byPosition(encoded));
  if (matched) return { value: matched.value, selectedLabel: matched.selectedLabel };
  return { value: encoded, selectedLabel: encoded };
}

interface TerminalApprovalCard {
  title: string;
  question: string;
  resolution: string;
}

export function buildTerminalApprovalCard({ title, question, resolution }: TerminalApprovalCard) {
  const children: CardChild[] = [];
  if (question) children.push(CardText(question));
  children.push(CardText(resolution, { style: 'muted' }));
  return Card({ title, children });
}

function terminalApprovalMessage(spec: TerminalApprovalCard) {
  return {
    card: buildTerminalApprovalCard(spec),
    fallbackText: [spec.title, spec.question, spec.resolution].filter(Boolean).join('\n\n'),
  };
}

export const UNSUBSCRIBED_MESSAGE_PATTERN = /.*/;

export function createChatSdkBridge(config: ChatSdkBridgeConfig): ChannelAdapter {
  const { adapter } = config;
  const transformText = (t: string): string => (config.transformOutboundText ? config.transformOutboundText(t) : t);
  let chat: Chat | null = null;
  let state: SqliteStateAdapter | null = null;
  let setupConfig: ChannelSetup;
  let gatewayAbort: AbortController | null = null;
  let gatewayReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let localWebhookServer: http.Server | null = null;
  let sharedWebhookRegistered = false;
  let acceptingInbound = false;
  let stopAcceptingPromise: Promise<void> | null = null;

  async function messageToInbound(message: ChatMessage, isMention: boolean): Promise<InboundMessage> {
    const serialized = await serializeChatSdkMessageForInbound(
      message as unknown as ChatSdkMessageForInboundLike,
      config.extractReplyContext,
      config.extractTopicContext,
    );

    return {
      id: message.id,
      kind: 'chat-sdk',
      content: serialized,
      timestamp: message.metadata.dateSent.toISOString(),
      isMention,
    };
  }

  function messageToInboundReceipt(message: ChatMessage, isMention: boolean): InboundMessage {
    return {
      id: message.id,
      kind: 'chat-sdk',
      content: serializeChatSdkMessageReceipt(
        message as unknown as ChatSdkMessageForInboundLike,
        config.extractReplyContext,
        config.extractTopicContext,
      ),
      timestamp: message.metadata.dateSent.toISOString(),
      isMention,
    };
  }

  function trackAcceptedWork<T>(work: Promise<T>): Promise<T> {
    return setupConfig.trackWork ? setupConfig.trackWork(work) : work;
  }

  async function stopPollingIngress(): Promise<void> {
    const pollingAdapter = adapter as typeof adapter & {
      stopPolling?: () => void | Promise<void>;
    };
    if (!pollingAdapter.stopPolling) return;
    try {
      await pollingAdapter.stopPolling.call(adapter);
    } catch (err) {
      log.error('Failed to stop polling channel ingress', { adapter: adapter.name, err });
      throw err;
    }
  }

  function closeLocalWebhookIngress(serverToClose: http.Server | null): Promise<void> {
    if (!serverToClose) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      try {
        serverToClose.close((err) => {
          if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(err);
          else resolve();
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ERR_SERVER_NOT_RUNNING') resolve();
        else reject(err);
      }
    });
  }

  async function rejectLateSetup(input: { localServer?: http.Server; sharedRoute?: boolean } = {}): Promise<never> {
    gatewayAbort?.abort();
    if (gatewayReconnectTimer) {
      clearTimeout(gatewayReconnectTimer);
      gatewayReconnectTimer = null;
    }

    const cleanup: Promise<unknown>[] = [stopPollingIngress(), closeLocalWebhookIngress(input.localServer ?? null)];
    if (input.sharedRoute) cleanup.push(Promise.resolve().then(() => unregisterWebhookRoute(adapter.name)));
    const chatToShutdown = chat;
    if (chatToShutdown) cleanup.push(Promise.resolve().then(() => chatToShutdown.shutdown()));
    const settled = await Promise.allSettled(cleanup);
    chat = null;
    state = null;
    localWebhookServer = null;
    sharedWebhookRegistered = false;
    const failures = settled.filter((item): item is PromiseRejectedResult => item.status === 'rejected');
    const stopped = new Error(`Chat SDK setup for ${adapter.name} completed after inbound shutdown began`);
    if (failures.length > 0) {
      throw new AggregateError([stopped, ...failures.map((item) => item.reason)], stopped.message);
    }
    throw stopped;
  }

  function acceptMessage(thread: { id: string }, message: ChatMessage, isMention: boolean): Promise<void> | undefined {
    const channelId = adapter.channelIdFromThreadId(thread.id);
    setupConfig.onInboundObserved?.(channelId, thread.id, messageToInboundReceipt(message, isMention));
    if (!acceptingInbound) return;
    return trackAcceptedWork(
      (async () => {
        await setupConfig.onInbound(channelId, thread.id, await messageToInbound(message, isMention));
      })(),
    );
  }

  const bridge: ChannelAdapter = {
    name: adapter.name,
    channelType: adapter.name,
    supportsThreads: config.supportsThreads,

    async setup(hostConfig: ChannelSetup) {
      setupConfig = hostConfig;
      acceptingInbound = true;
      stopAcceptingPromise = null;

      state = new SqliteStateAdapter();

      chat = new Chat({
        adapters: { [adapter.name]: adapter },
        userName: adapter.userName || 'NanoClaw',
        concurrency: config.concurrency ?? 'concurrent',
        state,
        logger: 'silent',
      });

      chat.onSubscribedMessage((thread, message) => {
        return acceptMessage(thread, message, message.isMention === true);
      });

      chat.onNewMention((thread, message) => {
        return acceptMessage(thread, message, true);
      });

      chat.onDirectMessage((thread, message) => {
        const channelId = adapter.channelIdFromThreadId(thread.id);
        setupConfig.onInboundObserved?.(channelId, thread.id, messageToInboundReceipt(message, true));
        if (!acceptingInbound) return;
        log.info('Inbound DM received', {
          adapter: adapter.name,
          channelId,
          sender: (message.author as any)?.fullName ?? (message.author as any)?.userId ?? 'unknown',
          threadId: thread.id,
        });
        return trackAcceptedWork(
          (async () => {
            await setupConfig.onInbound(channelId, thread.id, await messageToInbound(message, true));
          })(),
        );
      });

      chat.onNewMessage(UNSUBSCRIBED_MESSAGE_PATTERN, (thread, message) => {
        return acceptMessage(thread, message, false);
      });

      // Slash commands (`/clear`, `/compact`, …). The SDK dispatches these to
      // onSlashCommand EXCLUSIVELY — the four message handlers above never see
      // a `/command` message because the adapter's processUpdate skips the
      // normal path once the leading token parses as a bot_command. Without
      // this handler the host command-gate never runs for slash commands:
      // post-v2-migration `/clear` stopped clearing the session because the
      // bridge dropped the event here. Platforms that can't resolve the routing
      // primitives (no extractCommandContext) keep dropping — a safe no-op.
      if (config.extractCommandContext) {
        chat.onSlashCommand((event) => {
          const ctx = config.extractCommandContext!(event);
          if (!ctx) return;
          setupConfig.onInboundObserved?.(
            ctx.channelId,
            ctx.threadId,
            buildSlashCommandReceipt(event, ctx, config.extractReplyContext),
          );
          if (!acceptingInbound) return;
          return trackAcceptedWork(
            (async () => {
              const inbound = await buildSlashCommandInbound(event, ctx, config.extractReplyContext);
              log.info('Inbound slash command forwarded', {
                adapter: adapter.name,
                command: event.command,
                channelId: ctx.channelId,
                threadId: ctx.threadId,
              });
              await setupConfig.onInbound(ctx.channelId, ctx.threadId, inbound);
            })(),
          );
        });
      }

      chat.onAction((event) => {
        if (!acceptingInbound) return;
        return trackAcceptedWork(
          (async () => {
            if (setupConfig.waitForHostReady && !(await setupConfig.waitForHostReady())) return;
            if (!event.actionId.startsWith('ncq:')) {
              if (config.onUnhandledAction) {
                try {
                  await config.onUnhandledAction(event);
                } catch (err) {
                  log.warn('chat-sdk-bridge onUnhandledAction threw', { err, actionId: event.actionId });
                }
              }
              return;
            }
            const parts = event.actionId.split(':');
            if (parts.length < 3) return;
            const questionId = parts[1];
            const encodedOption = parts.slice(2).join(':') || event.value || '';
            const userId = event.user?.userId || '';

            const render = getAskQuestionRender(questionId);
            const title = render?.title ?? '❓ Question';
            const { value: selectedOption, selectedLabel } = resolveAskQuestionOption(render, encodedOption);
            const disposition = await setupConfig.onAction(questionId, selectedOption, userId);
            if (disposition !== 'acknowledge') return;

            const actorName = event.user?.userName || event.user?.fullName || '';
            const resolution = actorName ? `${selectedLabel} by ${actorName}` : selectedLabel;
            try {
              await adapter.editMessage(
                event.threadId,
                event.messageId,
                render?.question
                  ? terminalApprovalMessage({ title, question: render.question, resolution })
                  : { markdown: `${title}\n\n${resolution}` },
              );
            } catch (err) {
              log.warn('Failed to update card after action', { err });
            }
          })(),
        );
      });

      await chat.initialize();
      if (!acceptingInbound) await rejectLateSetup();

      const gatewayAdapter = adapter as GatewayAdapter;
      if (gatewayAdapter.startGatewayListener) {
        gatewayAbort = new AbortController();
        const runAbort = gatewayAbort;

        const localWebhook = await startLocalWebhookServer(gatewayAdapter, setupConfig, config.botToken);
        if (!acceptingInbound) await rejectLateSetup({ localServer: localWebhook.server });
        localWebhookServer = localWebhook.server;

        let gatewayReconnectAttempt = 0;
        const scheduleGatewayRestart = (err: unknown) => {
          if (runAbort.signal.aborted || !acceptingInbound) return;
          gatewayReconnectAttempt += 1;
          const delay = nextDelayMs(gatewayReconnectAttempt, { baseMs: 5000 });
          log.error('Gateway listener error, restarting with backoff', {
            adapter: adapter.name,
            attempt: gatewayReconnectAttempt,
            delayMs: delay,
            err,
          });
          gatewayReconnectTimer = setTimeout(() => {
            gatewayReconnectTimer = null;
            startGateway();
          }, delay);
        };
        const startGateway = () => {
          if (runAbort.signal.aborted || !acceptingInbound) return;
          let listenerPromise: Promise<unknown> | undefined;
          void gatewayAdapter.startGatewayListener!(
            {
              waitUntil: (p: Promise<unknown>) => {
                listenerPromise = p;
              },
            },
            24 * 60 * 60 * 1000,
            runAbort.signal,
            localWebhook.url,
          )
            .then(() => {
              if (!listenerPromise) return;
              void listenerPromise
                .then(() => {
                  if (runAbort.signal.aborted || !acceptingInbound) return;
                  log.info('Gateway listener expired, restarting', { adapter: adapter.name });
                  gatewayReconnectAttempt = 0;
                  startGateway();
                })
                .catch(scheduleGatewayRestart);
            })
            .catch(scheduleGatewayRestart);
        };
        startGateway();
        log.info('Gateway listener started', { adapter: adapter.name });
      } else {
        await registerWebhookAdapter(chat, adapter.name);
        if (!acceptingInbound) await rejectLateSetup({ sharedRoute: true });
        sharedWebhookRegistered = true;
      }

      log.info('Chat SDK bridge initialized', { adapter: adapter.name });
    },

    async deliver(
      platformId: string,
      threadId: string | null,
      message,
      receiptController,
    ): Promise<string | undefined> {
      const tid = threadId ?? platformId;
      const content = message.content as Record<string, unknown>;

      if (content.operation === 'edit' && content.messageId) {
        const terminalCard = content.terminalCard as Partial<TerminalApprovalCard> | undefined;
        const hasTerminalCard =
          !!terminalCard &&
          typeof terminalCard.title === 'string' &&
          typeof terminalCard.question === 'string' &&
          typeof terminalCard.resolution === 'string';
        const markdown = transformText((content.text as string) || (content.markdown as string) || '');
        await sendPlatformCallWithReceipt(
          receiptController,
          {
            kind: 'chat-sdk.editMessage',
            content: hasTerminalCard
              ? JSON.stringify({ messageId: content.messageId, terminalCard })
              : JSON.stringify({ messageId: content.messageId, markdown }),
          },
          async () => {
            await adapter.editMessage(
              tid,
              content.messageId as string,
              hasTerminalCard ? terminalApprovalMessage(terminalCard as TerminalApprovalCard) : { markdown },
            );
            return undefined;
          },
        );
        return;
      }

      // Remove an earlier message. Platforms refuse some deletions (Telegram
      // only lets a bot delete what it sent in the last 48 hours); when the
      // sender gave replacement text, the message is edited to that instead.
      if (content.operation === 'delete' && content.messageId) {
        const messageId = content.messageId as string;
        const fallback = typeof content.text === 'string' && content.text.trim() ? transformText(content.text) : null;
        await sendPlatformCallWithReceipt(
          receiptController,
          { kind: 'chat-sdk.deleteMessage', content: JSON.stringify({ messageId, fallback }) },
          async () => {
            try {
              await adapter.deleteMessage(tid, messageId);
            } catch (err) {
              const transient =
                err instanceof Error && (err.name === 'AdapterRateLimitError' || err.name === 'NetworkError');
              if (transient) throw err;
              if (err instanceof Error && /message to delete not found/i.test(err.message)) return undefined;
              if (!fallback) throw err;
              log.info('Message could not be deleted; editing it instead', { adapter: adapter.name, err });
              await adapter.editMessage(tid, messageId, { markdown: fallback });
            }
            return undefined;
          },
        );
        return;
      }

      if (content.operation === 'reaction' && content.messageId && content.emoji) {
        await sendPlatformCallWithReceipt(
          receiptController,
          {
            kind: 'chat-sdk.addReaction',
            content: JSON.stringify({ messageId: content.messageId, emoji: content.emoji }),
          },
          async () => {
            await adapter.addReaction(tid, content.messageId as string, content.emoji as string);
            return undefined;
          },
        );
        return;
      }

      if (content.type === 'ask_question' && content.questionId && content.options) {
        const questionId = content.questionId as string;
        const title = content.title as string;
        const question = content.question as string;
        if (!title) {
          log.error('ask_question missing required title — skipping delivery', { questionId });
          return;
        }
        const options: NormalizedOption[] = normalizeOptions(content.options as never);
        const card = Card({
          title,
          children: [
            CardText(question),
            Actions([
              ...options.map((opt, index) =>
                Button({
                  id: `ncq:${questionId}:${encodeAskQuestionOptionSuffix(questionId, opt.value, index)}`,
                  label: opt.label,
                }),
              ),
              ...questionLinkButton(content.link),
            ]),
          ],
        });
        const fallbackText = `${title}\n\n${question}\nOptions: ${options.map((o) => o.label).join(', ')}`;
        return sendPlatformCallWithReceipt(
          receiptController,
          {
            kind: 'chat-sdk.postMessage.card',
            content: JSON.stringify({ questionId, title, question, options, fallbackText }),
          },
          async () => {
            const result = await adapter.postMessage(tid, { card, fallbackText });
            return result?.id;
          },
        );
      }

      const rawText = (content.markdown as string) || (content.text as string);
      const text = rawText ? transformText(rawText) : rawText;
      if (text) {
        const fileUploads = message.files?.map((f: { data: Buffer; filename: string; mimeType?: string }) => ({
          data: f.data,
          filename: f.filename,
          ...(f.mimeType ? { mimeType: f.mimeType } : {}),
        }));

        const chunks =
          config.maxTextLength && text.length > config.maxTextLength
            ? splitForLimit(text, config.maxTextLength)
            : [text];
        let firstId: string | undefined;
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const attachFiles = i === 0 && fileUploads && fileUploads.length > 0;
          const platformMessageId = await sendPlatformCallWithReceipt(
            receiptController,
            {
              kind: 'chat-sdk.postMessage',
              content: JSON.stringify({ markdown: chunk }),
              files: attachFiles ? message.files : undefined,
            },
            async () => {
              const result = await adapter.postMessage(
                tid,
                attachFiles ? { markdown: chunk, files: fileUploads } : { markdown: chunk },
              );
              return result?.id;
            },
          );
          if (i === 0) firstId = platformMessageId;
        }
        return firstId;
      } else if (message.files && message.files.length > 0) {
        const fileUploads = message.files.map((f: { data: Buffer; filename: string; mimeType?: string }) => ({
          data: f.data,
          filename: f.filename,
          ...(f.mimeType ? { mimeType: f.mimeType } : {}),
        }));
        return sendPlatformCallWithReceipt(
          receiptController,
          { kind: 'chat-sdk.postMessage', content: JSON.stringify({ markdown: '' }), files: message.files },
          async () => {
            const result = await adapter.postMessage(tid, { markdown: '', files: fileUploads });
            return result?.id;
          },
        );
      }
    },

    async setTyping(platformId: string, threadId: string | null) {
      const tid = threadId ?? platformId;
      await adapter.startTyping(tid);
    },

    stopAccepting(): Promise<void> {
      if (stopAcceptingPromise) return stopAcceptingPromise;
      acceptingInbound = false;

      gatewayAbort?.abort();
      if (gatewayReconnectTimer) {
        clearTimeout(gatewayReconnectTimer);
        gatewayReconnectTimer = null;
      }

      let sharedWebhookStop: Promise<void> = Promise.resolve();
      if (sharedWebhookRegistered) {
        sharedWebhookRegistered = false;
        sharedWebhookStop = unregisterWebhookRoute(adapter.name);
      }

      const pollingStop = stopPollingIngress();

      const serverToClose = localWebhookServer;
      localWebhookServer = null;
      const localServerStop = closeLocalWebhookIngress(serverToClose);
      stopAcceptingPromise = Promise.all([sharedWebhookStop, pollingStop, localServerStop]).then(() => undefined);
      return stopAcceptingPromise;
    },

    async teardown() {
      const failures: unknown[] = [];
      try {
        await bridge.stopAccepting?.();
      } catch (err) {
        failures.push(err);
      }
      try {
        if (chat) await chat.shutdown();
      } catch (err) {
        failures.push(err);
      }
      chat = null;
      state = null;
      log.info('Chat SDK bridge shut down', { adapter: adapter.name });
      if (failures.length > 0) {
        throw new AggregateError(failures, `Chat SDK bridge ${adapter.name} failed to shut down cleanly`);
      }
    },

    isConnected() {
      return chat !== null;
    },

    async subscribe(_platformId: string, threadId: string) {
      if (!state) throw new Error(`Chat SDK bridge is not initialized: ${adapter.name}`);
      await state.subscribe(threadId);
    },
  };

  if (adapter.openDM) {
    bridge.openDM = async (userHandle: string): Promise<string> => {
      const threadId = await adapter.openDM!(userHandle);
      return adapter.channelIdFromThreadId(threadId);
    };
  }

  return bridge;
}

function startLocalWebhookServer(
  adapter: GatewayAdapter,
  setupConfig: ChannelSetup,
  botToken?: string,
): Promise<{ url: string; server: http.Server }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const acceptedRequest = new Promise<void>((resolveRequest, rejectRequest) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('error', rejectRequest);
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString();
          handleForwardedEvent(body, adapter, setupConfig, botToken).then(resolveRequest, rejectRequest);
        });
      });
      const trackedRequest = setupConfig.trackWork ? setupConfig.trackWork(acceptedRequest) : acceptedRequest;
      void trackedRequest
        .then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        })
        .catch((err) => {
          log.error('Webhook server error', { err });
          res.writeHead(500);
          res.end('{"error":"internal"}');
        });
    });

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeAllListeners('error');
      server.on('error', (err) => log.error('Local Gateway webhook server error', { adapter: adapter.name, err }));
      const addr = server.address() as { port: number };
      const url = `http://127.0.0.1:${addr.port}/webhook`;
      log.info('Local webhook server started', { port: addr.port });
      resolve({ url, server });
    });
  });
}

export async function handleForwardedEvent(
  body: string,
  adapter: GatewayAdapter,
  setupConfig: ChannelSetup,
  botToken?: string,
): Promise<void> {
  let event: { type: string; data: Record<string, unknown> };
  try {
    event = JSON.parse(body);
  } catch {
    return;
  }

  if (event.type === 'GATEWAY_INTERACTION_CREATE' && event.data) {
    const interaction = event.data;
    // type 3 = MessageComponent (button/select)
    if (interaction.type === 3) {
      const customId = (interaction.data as Record<string, unknown>)?.custom_id as string;
      const user = (interaction.member as Record<string, unknown>)?.user as Record<string, string> | undefined;
      const interactionId = interaction.id as string;
      const interactionToken = interaction.token as string;

      let questionId: string | undefined;
      let encodedOption: string | undefined;
      if (customId?.startsWith('ncq:')) {
        const colonIdx = customId.indexOf(':', 4);
        if (colonIdx !== -1) {
          questionId = customId.slice(4, colonIdx);
          encodedOption = customId.slice(colonIdx + 1);
        }
      }

      const originalEmbeds =
        ((interaction.message as Record<string, unknown>)?.embeds as Array<Record<string, unknown>>) || [];
      const originalDescription = (originalEmbeds[0]?.description as string) || '';
      const render = questionId ? getAskQuestionRender(questionId) : undefined;
      const cardTitle = render?.title ?? ((originalEmbeds[0]?.title as string) || '❓ Question');
      const resolved = encodedOption !== undefined ? resolveAskQuestionOption(render, encodedOption) : undefined;
      const selectedOption = resolved?.value;
      const selectedLabel = resolved?.selectedLabel ?? customId;
      if (!questionId || !selectedOption) return;
      const disposition = await setupConfig.onAction(questionId, selectedOption, user?.id || '');
      if (disposition !== 'acknowledge') return;
      const actorName = user?.global_name || user?.username || '';
      const resolution = actorName ? `${selectedLabel} by ${actorName}` : selectedLabel;
      try {
        await fetch(`https://discord.com/api/v10/interactions/${interactionId}/${interactionToken}/callback`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 7, // UPDATE_MESSAGE — acknowledge + update in one call
            data: {
              embeds: [
                {
                  title: cardTitle,
                  description: originalDescription || render?.question || '',
                  footer: { text: resolution },
                },
              ],
              components: [],
            },
          }),
        });
      } catch (err) {
        log.error('Failed to update interaction', { err });
      }

      return;
    }
  }

  const fakeRequest = new Request('http://localhost/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-discord-gateway-token': botToken || '',
    },
    body,
  });
  await adapter.handleWebhook(fakeRequest, {});
}
