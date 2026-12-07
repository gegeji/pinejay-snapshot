import { degradeTelegramRichBlocks } from './telegram-rich-message.js';
import { readSetting } from '../config-store/settings-reader.js';
import fs from 'fs';
import path from 'path';

import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import { WechatClient } from './wechat/client.js';
import { quotedMessage, weixinMessageId } from './wechat/inbound.js';
import { MessageType, WechatPermanentError, type WeixinMessage } from './wechat/protocol.js';

import { readEnvFile } from '../env.js';
import { DATA_DIR } from '../config.js';
import { recordRuntimeEvent } from '../db/runtime-events.js';
import { log } from '../log.js';
import { isLegitimateFileMissing } from '../util/legitimate-missing.js';
import { claimingInboundPolicy, registerChannelAdapter } from './channel-registry.js';
import type {
  ChannelAdapter,
  ChannelSetup,
  InboundMessage,
  OutboundMessage,
  PlatformCallPart,
  PlatformCallReceiptController,
} from './adapter.js';
import { isNetworkAvailable, nextDelayMs } from '../util/backoff.js';
import { loadWechatContextToken, saveWechatContextToken } from './wechat-context.js';

function sendPlatformCallWithReceipt(
  controller: PlatformCallReceiptController | undefined,
  part: PlatformCallPart,
  call: () => Promise<string | undefined>,
): Promise<string | undefined> {
  return controller ? controller.send(part, call) : call();
}

const DATA_SUBDIR = path.join(DATA_DIR, 'wechat');
const AUTH_FILE = path.join(DATA_SUBDIR, 'auth.json');
const SYNC_BUF_FILE = path.join(DATA_SUBDIR, 'sync-buf.txt');
const CONTEXT_FILE = path.join(DATA_SUBDIR, 'contexts.json');

interface SavedAuth {
  botToken: string;
  accountId: string;
  baseUrl?: string;
  operatorUserId?: string;
}

function loadAuth(): SavedAuth | null {
  let raw: string;
  try {
    raw = fs.readFileSync(AUTH_FILE, 'utf8');
  } catch (err) {
    if (isLegitimateFileMissing(err)) return null;
    log.error('wechat: auth.json unreadable; explicit authentication required', {
      file: AUTH_FILE,
      err,
    });
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'WeChat auth file unreadable; explicit authentication required',
      detail: {
        kind: 'observability.event-write-failed',
        originalKind: 'credential-file-corrupt',
        error: err instanceof Error ? err.message : String(err),
      },
    });
    return null;
  }
  try {
    return JSON.parse(raw) as SavedAuth;
  } catch (err) {
    log.error('wechat: auth.json failed JSON.parse; explicit authentication required', {
      file: AUTH_FILE,
      err,
    });
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'WeChat auth file corrupt (parse failure); explicit authentication required',
      detail: {
        kind: 'observability.event-write-failed',
        originalKind: 'credential-file-corrupt',
        error: err instanceof Error ? err.message : String(err),
      },
    });
    return null;
  }
}

function loadSyncBuf(): string | undefined {
  try {
    return fs.readFileSync(SYNC_BUF_FILE, 'utf8');
  } catch {
    return undefined;
  }
}

function saveSyncBuf(buf: string): void {
  fs.mkdirSync(DATA_SUBDIR, { recursive: true });
  fs.writeFileSync(SYNC_BUF_FILE, buf);
}

function messageText(msg: OutboundMessage): string {
  if (typeof msg.content === 'string') return degradeTelegramRichBlocks(msg.content);
  const c = msg.content as Record<string, unknown>;
  const text = (c.text as string) || (c.markdown as string);
  return text ? degradeTelegramRichBlocks(text) : JSON.stringify(msg.content);
}

registerChannelAdapter('wechat', {
  factory: () => {
    const env = readEnvFile(['WECHAT_ENABLED']);
    if (readSetting('WECHAT_ENABLED', env.WECHAT_ENABLED) !== 'true') return null;

    const saved = loadAuth();
    if (!saved) {
      log.info('WeChat: skipped; run channel-state-maintenance with wechat-reauth to authenticate');
      return null;
    }

    let client: WechatClient | null = null;
    let setupConfig: ChannelSetup;
    let connected = false;
    let accountId: string | undefined;
    let monitorStop = false;
    let acceptingInbound = false;
    let monitorLoopPromise: Promise<void> | null = null;
    let monitorDelayTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveMonitorDelay: (() => void) | null = null;
    let stopAcceptingPromise: Promise<void> | null = null;

    function cancelMonitorDelay(): void {
      if (monitorDelayTimer) clearTimeout(monitorDelayTimer);
      monitorDelayTimer = null;
      const resolve = resolveMonitorDelay;
      resolveMonitorDelay = null;
      resolve?.();
    }

    function waitForMonitorDelay(delayMs: number): Promise<void> {
      if (monitorStop) return Promise.resolve();
      return new Promise<void>((resolve) => {
        resolveMonitorDelay = resolve;
        monitorDelayTimer = setTimeout(() => {
          monitorDelayTimer = null;
          resolveMonitorDelay = null;
          resolve();
        }, delayMs);
      });
    }

    const restoreClient = async (): Promise<WechatClient> => {
      const c = new WechatClient({
        token: saved.botToken,
        baseUrl: saved.baseUrl,
        accountId: saved.accountId,
      });
      accountId = saved.accountId;
      log.info('WeChat: resumed from saved auth', { accountId });
      return c;
    };

    async function onMessage(msg: WeixinMessage): Promise<void> {
      if (!acceptingInbound) return;
      if (msg.message_type !== MessageType.USER) return;
      if (accountId && msg.from_user_id && msg.context_token) {
        try {
          saveWechatContextToken(CONTEXT_FILE, accountId, msg.from_user_id, msg.context_token);
        } catch (error) {
          log.error('WeChat context persistence failed', { err: error });
          recordRuntimeEvent({
            severity: 'error',
            summary: 'WeChat reply context could not be persisted',
            detail: {
              kind: 'observability.event-write-failed',
              originalKind: 'wechat.context-persistence',
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      }

      const isGroup = !!msg.group_id;
      const platformIdRaw = isGroup ? msg.group_id! : msg.from_user_id!;
      const platformId = `wechat:${platformIdRaw}`;
      const senderId = `wechat:${msg.from_user_id ?? 'unknown'}`;
      const text = WechatClient.extractText(msg);
      const mediaRefs = WechatClient.inboundMedia(msg);
      const quote = quotedMessage(msg.item_list);
      const content: Record<string, unknown> = {
        text,
        senderId,
        sender: msg.from_user_id,
        senderName: msg.from_user_id,
        isGroup,
        ...(quote ? { replyTo: quote } : {}),
        ...(mediaRefs.length > 0
          ? { attachments: mediaRefs.map((ref) => ({ type: ref.kind, status: 'pending', name: ref.name })) }
          : {}),
      };
      const inbound: InboundMessage = {
        id: weixinMessageId(msg) ?? String(msg.seq ?? Date.now()),
        kind: 'chat',
        content,
        timestamp: new Date(msg.create_time_ms ?? Date.now()).toISOString(),
        isMention: isGroup ? undefined : true,
      };

      const inboundEvent = {
        channelType: 'wechat',
        platformId,
        threadId: null,
        messageId: inbound.id,
        senderId,
        text,
        isGroup,
      };
      const inboundPolicy = text ? claimingInboundPolicy(inboundEvent) : undefined;
      const isLocalCommandCandidate = inboundPolicy !== undefined;
      const observedInbound: InboundMessage = isLocalCommandCandidate
        ? { ...inbound, replayDisposition: 'discard' }
        : inbound;

      setupConfig.onInboundObserved?.(platformId, null, observedInbound);

      if (inboundPolicy) {
        try {
          if (inboundPolicy.accepts(inboundEvent)) {
            if (setupConfig.waitForHostReady && !(await setupConfig.waitForHostReady())) {
              setupConfig.completeInboundWithoutRouting?.(platformId, null, observedInbound);
              return;
            }
            if (!setupConfig.consumeInboundAtomically) {
              throw new Error('WeChat /ch requires a synchronous consumeInboundAtomically host callback');
            }
            let reply: string | undefined;
            const outcome = setupConfig.consumeInboundAtomically(platformId, null, observedInbound, () => {
              const decision = inboundPolicy.handle(inboundEvent);
              if (decision.decision === 'handled') {
                reply = decision.reply;
                return { kind: 'intercepted' as const };
              }
              return decision.decision === 'refused'
                ? { kind: 'rejected' as const }
                : { kind: 'not-intercepted' as const };
            });
            if (outcome.kind === 'intercepted') {
              if (reply !== undefined) {
                try {
                  await client?.sendText(platformIdRaw, reply);
                } catch (err) {
                  log.warn('WeChat /ch reply failed', { to: platformIdRaw, err });
                }
              }
              return;
            }
            if (outcome.kind === 'already-consumed') return;
            if (outcome.kind === 'rejected') return;
          } else {
            setupConfig.onInboundObserved?.(platformId, null, inbound);
          }
        } catch (err) {
          log.warn('WeChat /ch intercept threw', { err });
          try {
            setupConfig.completeInboundWithoutRouting?.(platformId, null, observedInbound);
          } catch (terminalErr) {
            log.error('WeChat /ch terminal receipt failed', { err: terminalErr, platformId });
          }
          return;
        }
      }

      let routedInbound = inbound;
      const mediaClient = client;
      if (mediaRefs.length > 0 && mediaClient) {
        const attachments = await Promise.all(
          mediaRefs.map(async (ref) => {
            try {
              const media = await mediaClient.downloadInboundMedia(ref);
              return {
                type: ref.kind,
                status: 'available',
                name: media.name,
                mimeType: media.mimeType,
                size: media.data.length,
                data: media.data.toString('base64'),
              };
            } catch (err) {
              log.warn('WeChat inbound media download failed', { platformId, kind: ref.kind, err });
              return {
                type: ref.kind,
                status: 'unavailable',
                name: ref.name,
                reason: err instanceof Error ? err.message : String(err),
              };
            }
          }),
        );
        routedInbound = { ...inbound, content: { ...content, attachments } };
      }
      const inboundWork = setupConfig.onInbound(platformId, null, routedInbound);
      setupConfig.onMetadata(platformId, undefined, isGroup);
      log.info('WeChat inbound', {
        platformId,
        senderId,
        isGroup,
        hint: 'if not wired yet, run: pnpm exec tsx .claude/skills/add-wechat/scripts/wire-dm.ts',
      });
      await inboundWork;
    }

    const adapter: ChannelAdapter = {
      name: 'wechat',
      channelType: 'wechat',
      supportsThreads: false,

      async setup(config: ChannelSetup) {
        setupConfig = config;
        acceptingInbound = true;
        stopAcceptingPromise = null;

        const loggedInClient = await restoreClient();
        if (!acceptingInbound) {
          loggedInClient.stop();
          throw new Error('WeChat setup completed after inbound shutdown began');
        }
        client = loggedInClient;

        client.on('message', (msg: WeixinMessage) => {
          if (!acceptingInbound) return;
          log.info('WeChat raw msg', {
            id: msg.message_id ?? msg.seq,
            type: msg.message_type,
            isGroup: !!msg.group_id,
            from: msg.from_user_id,
            hasText: !!WechatClient.extractText(msg),
          });
          const work = onMessage(msg);
          const tracked = setupConfig.trackWork ? setupConfig.trackWork(work) : work;
          void tracked.catch((err) => log.warn('WeChat: onMessage error', { err }));
        });
        client.on('error', (err) => log.warn('WeChat: poll error', { err }));
        client.on('sessionExpired', (err: unknown) => {
          log.error('WeChat: session expired; run channel-state-maintenance with wechat-reauth', { err });
          connected = false;
          recordRuntimeEvent({
            severity: 'warn',
            summary: 'WeChat login expired; polling pauses for an hour, re-scan if it does not recover',
            detail: {
              kind: 'channel.session-expired',
              channelType: 'wechat',
              accountId: accountId ?? '',
              error: err instanceof Error ? err.message : String(err),
            },
          });
        });
        client.on('sessionRestored', () => {
          log.info('WeChat: session restored');
          connected = true;
          recordRuntimeEvent({
            severity: 'info',
            summary: 'WeChat login works again',
            detail: { kind: 'channel.session-restored', channelType: 'wechat', accountId: accountId ?? '' },
          });
        });

        monitorStop = false;
        let monitorAttempt = 0;
        const liveClient = client;
        monitorLoopPromise = (async () => {
          while (!monitorStop) {
            try {
              const networkAvailable = await isNetworkAvailable();
              if (monitorStop) break;
              if (!networkAvailable) {
                await waitForMonitorDelay(30_000);
                continue;
              }
              await liveClient.start({ loadSyncBuf, saveSyncBuf });
              if (monitorStop) break;
              log.warn('WeChat: monitor exited cleanly — restarting');
              monitorAttempt = 1;
              await waitForMonitorDelay(nextDelayMs(monitorAttempt, { baseMs: 5000 }));
            } catch (err) {
              if (monitorStop) break;
              monitorAttempt += 1;
              const delay = nextDelayMs(monitorAttempt, { baseMs: 5000 });
              log.error('WeChat: monitor loop crashed — restarting with backoff', {
                err,
                attempt: monitorAttempt,
                delayMs: delay,
              });
              await waitForMonitorDelay(delay);
            }
          }
        })();
        void monitorLoopPromise.catch((err) => log.error('WeChat: monitor restart loop fatal', { err }));

        connected = true;
        log.info('WeChat adapter ready', { accountId });
      },

      stopAccepting(): Promise<void> {
        if (stopAcceptingPromise) return stopAcceptingPromise;
        monitorStop = true;
        acceptingInbound = false;
        connected = false;
        cancelMonitorDelay();
        client?.stop();
        stopAcceptingPromise =
          monitorLoopPromise?.then(
            () => undefined,
            () => undefined,
          ) ?? Promise.resolve();
        return stopAcceptingPromise;
      },

      async teardown() {
        await adapter.stopAccepting?.();
        monitorLoopPromise = null;
        client = null;
      },

      isConnected() {
        return connected;
      },

      async deliver(
        platformId: string,
        _threadId: string | null,
        message: OutboundMessage,
        receiptController?: PlatformCallReceiptController,
      ): Promise<string | undefined> {
        if (!client) return undefined;
        const activeClient = client;
        const to = platformId.replace(/^wechat:/, '');
        const contextToken =
          activeClient.getContextToken(to) ??
          (accountId ? loadWechatContextToken(CONTEXT_FILE, accountId, to) : undefined);
        const text = messageText(message);
        const files = message.files ?? [];

        const hasRealText = (() => {
          if (typeof message.content === 'string') return message.content.length > 0;
          const c = (message.content ?? {}) as Record<string, unknown>;
          return Boolean(c.text) || Boolean(c.markdown);
        })();

        try {
          if (files.length > 0) {
            let firstMsgId: string | undefined;
            if (hasRealText) {
              firstMsgId = await sendPlatformCallWithReceipt(
                receiptController,
                { kind: 'wechat.sendText', content: JSON.stringify({ to, text }) },
                () => activeClient.sendText(to, text, contextToken),
              );
            }
            for (const file of files) {
              const msgId = await sendPlatformCallWithReceipt(
                receiptController,
                { kind: 'wechat.sendMedia', content: JSON.stringify({ to }), files: [file] },
                () => activeClient.sendMedia(to, { data: file.data, filename: file.filename }, contextToken),
              );
              firstMsgId ??= msgId;
            }
            return firstMsgId;
          }

          if (!text) return undefined;
          return await activeClient.sendText(to, text, contextToken);
        } catch (err) {
          log.error('WeChat deliver failed', { platformId, files: files.length, err });
          if (err instanceof WechatPermanentError) {
            throw new PermanentDeliveryError(err.message, {
              reason: err.reason,
              throwSite: 'src/shared/channels/wechat.ts:deliver',
              errorClass: 'WechatPermanentError',
              evidence: { channelType: 'wechat', files: files.length },
            });
          }
          throw err;
        }
      },
    };

    return adapter;
  },
  capabilities: { maxMessageLength: 2000, lengthUnit: 'utf16' },
});
