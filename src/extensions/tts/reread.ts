import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type {
  ChannelCallback,
  ChannelCallbackContext,
  InlineKeyboard,
} from '../../shared/contracts/channel-callback.js';
import type { OutboundMessage } from '../../shared/contracts/host-capabilities.js';
import { log } from '../../shared/log.js';
import type { TtsAudioCache, TtsCacheMetadata } from './cache.js';
import { voiceCaption } from './caption.js';
import type { TelegramTtsConfig } from './config.js';
import { voiceReplyCopy } from './copy.js';
import { ExpressiveUnavailableError, type GoogleTtsSynthesizer } from './synthesizer.js';

export const REREAD_PREFIX = 'tts:x:';

const VOICE_FILE = 'voice.ogg';

function keyboard(label: string, cacheKey: string): { inline_keyboard: InlineKeyboard } {
  return { inline_keyboard: [[{ text: label, callback_data: `${REREAD_PREFIX}${cacheKey}` }]] };
}

export function rereadKeyboard(cacheKey: string): { inline_keyboard: InlineKeyboard } {
  return keyboard(voiceReplyCopy('voiceReply.reread.label'), cacheKey);
}

type RereadState = { state: 'running'; boot: string; at: string } | { state: 'done'; at: string };

const BOOT_ID = crypto.randomUUID();

export class RereadStateStore {
  constructor(
    private readonly dir: string,
    private readonly boot: string = BOOT_ID,
  ) {}

  private file(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  read(id: string): 'running' | 'done' | null {
    let parsed: RereadState;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file(id), 'utf8')) as RereadState;
    } catch {
      return null;
    }
    if (parsed.state === 'done') return 'done';
    return parsed.state === 'running' && parsed.boot === this.boot ? 'running' : null;
  }

  markRunning(id: string, at: string): void {
    this.write(id, { state: 'running', boot: this.boot, at });
  }

  markDone(id: string, at: string): void {
    this.write(id, { state: 'done', at });
  }

  clear(id: string): void {
    fs.rmSync(this.file(id), { force: true });
  }

  private write(id: string, state: RereadState): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const target = this.file(id);
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(state)}\n`);
    fs.renameSync(temp, target);
  }
}

export interface RereadDeps {
  config(): TelegramTtsConfig;
  cache(config: TelegramTtsConfig): Pick<TtsAudioCache, 'metadata'>;
  synthesizer(config: TelegramTtsConfig): Pick<GoogleTtsSynthesizer, 'expressive'>;
  expressiveSpentUsd(): number;
  states: RereadStateStore;
  send(agentGroupId: string, sessionId: string, message: OutboundMessage): void;
  run?(work: () => Promise<void>): void | Promise<void>;
}

function ownerOf(metadata: TtsCacheMetadata, ctx: ChannelCallbackContext) {
  const chatId = ctx.callback.message.chat.id;
  const topic = ctx.callback.message.message_thread_id;
  const platformId = `telegram:${chatId}`;
  const threadIds = topic === undefined ? [null, platformId] : [`${platformId}:${topic}`, String(topic)];
  return [...(metadata.deliveries ?? [])]
    .reverse()
    .find(
      (d) =>
        d.channelType === 'telegram' &&
        d.platformId === platformId &&
        threadIds.includes(d.threadId) &&
        d.agentGroupId &&
        d.sessionId,
    );
}

export function createRereadCallback(deps: RereadDeps): ChannelCallback {
  const inFlight = new Set<string>();

  return {
    prefix: REREAD_PREFIX,
    async handle(ctx) {
      const match = /^tts:x:([0-9a-f]{8,64})$/.exec(ctx.callback.data);
      if (!match) return;
      const cacheKey = match[1]!;
      if (!(await ctx.authorize('tts expressive re-read'))) return;

      const chatId = ctx.callback.message.chat.id;
      const messageId = ctx.callback.message.message_id;
      const id = `${cacheKey}_${chatId}_${messageId}`;
      const state = inFlight.has(id) ? 'running' : deps.states.read(id);
      if (state === 'running') return ctx.toast(voiceReplyCopy('voiceReply.reread.running'));
      if (state === 'done') return ctx.toast(voiceReplyCopy('voiceReply.reread.done'));

      const config = deps.config();
      const metadata = deps.cache(config).metadata(cacheKey);
      const owner = metadata && metadata.tier === 'standard' ? ownerOf(metadata, ctx) : undefined;
      if (!metadata || !owner || !config.expressive.serviceAccountFile) {
        log.warn('Expressive re-read cannot find its source', { cacheKey, found: Boolean(metadata) });
        return ctx.toast(voiceReplyCopy('voiceReply.reread.failed'));
      }
      if (deps.expressiveSpentUsd() >= config.expressive.monthlyUsd)
        return ctx.toast(voiceReplyCopy('voiceReply.reread.budget'));

      inFlight.add(id);
      deps.states.markRunning(id, ctx.now());
      await ctx.replaceKeyboard(keyboard(voiceReplyCopy('voiceReply.reread.running'), cacheKey));
      const work = async () => {
        try {
          const result = await deps.synthesizer(config).expressive(metadata.text, null);
          deps.send(owner.agentGroupId!, owner.sessionId!, {
            id: `tts-reread-${id}`,
            kind: 'telegram_voice',
            channelType: 'telegram',
            platformId: owner.platformId,
            threadId: owner.threadId,
            content: JSON.stringify({
              caption: voiceCaption('expressive', metadata.text),
              reply_to: `${chatId}:${messageId}`,
              files: [VOICE_FILE],
              tts: {
                provider: 'google',
                tier: result.tier,
                model: result.model,
                voice: result.voice,
                cacheKey: result.cacheKey,
              },
            }),
            files: [{ filename: VOICE_FILE, data: result.audio }],
          });
          deps.states.markDone(id, ctx.now());
          await ctx.replaceKeyboard(keyboard(voiceReplyCopy('voiceReply.reread.done'), cacheKey));
        } catch (err) {
          deps.states.clear(id);
          const budget = err instanceof ExpressiveUnavailableError && err.reason === 'budget';
          log.warn('Expressive re-read failed', { cacheKey, err });
          await ctx.replaceKeyboard(
            rereadKeyboard(cacheKey),
            budget ? voiceReplyCopy('voiceReply.reread.budget') : voiceReplyCopy('voiceReply.reread.failed'),
          );
        } finally {
          inFlight.delete(id);
        }
      };
      const run = deps.run ?? ((task: () => Promise<void>) => void task());
      await run(work);
    },
  };
}
