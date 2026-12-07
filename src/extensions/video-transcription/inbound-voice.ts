import fs from 'node:fs';
import path from 'node:path';

import type { InboundAttachmentView, InboundHook } from '../../shared/contracts/host-hooks.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getDeliveryAdapter } from '../../core/delivery/delivery.js';
import { log } from '../../shared/log.js';
import { transcribeInboundAudioBytes, type TranscribeLocalAudioResult } from './lib.js';
import type { VideoTranscriptionLanguage } from './types.js';
import type { AgentGroup } from '../../shared/types.js';

const VOICE_TRANSCRIPTION_ENV = 'NANOCLAW_VOICE_TRANSCRIPTION';

const MAX_DURATION_SEC = 180;

const TRANSCRIBE_TIMEOUT_MS = 30_000;

const VOICE_ECHO_PREFIX = '🎧';

export interface VoiceEchoTarget {
  channelType: string;
  platformId: string;
  threadId: string | null;
  text: string;
}

export type VoiceEchoSender = (target: VoiceEchoTarget) => void | Promise<void>;

export type InboundVoiceTranscriber = (input: {
  audioBytes: Buffer;
  language: VideoTranscriptionLanguage | null;
  maxDurationSec: number;
  fileExtension?: string;
}) => Promise<TranscribeLocalAudioResult>;

export interface ApplyInboundVoiceTranscriptionDeps {
  transcribe?: InboundVoiceTranscriber;
  env?: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
  logger?: Pick<typeof log, 'warn' | 'info' | 'debug'>;
  echo?: VoiceEchoSender;
}

export interface InboundVoiceMessage {
  text: string;
  readonly attachments: readonly InboundAttachmentView[];
  readonly platform: {
    readonly channel_type: string;
    readonly platform_id: string;
    readonly thread_id: string | null;
    readonly message_id: string;
  };
}

export async function applyInboundVoiceTranscription(
  canonical: InboundVoiceMessage,
  group: AgentGroup | undefined,
  deps: ApplyInboundVoiceTranscriptionDeps = {},
): Promise<void> {
  const env = deps.env ?? {};
  const logger = deps.logger ?? log;
  try {
    if (env[VOICE_TRANSCRIPTION_ENV] === '0') return;

    const audio = firstAudioAttachmentBytes(canonical.attachments);
    if (!audio) return;

    const transcribe = deps.transcribe ?? transcribeInboundAudioBytes;
    const timeoutMs = deps.timeoutMs ?? TRANSCRIBE_TIMEOUT_MS;

    const result = await withTimeout(
      () =>
        transcribe({
          audioBytes: audio.bytes,
          language: null,
          maxDurationSec: MAX_DURATION_SEC,
          fileExtension: audio.extension,
        }),
      timeoutMs,
    );

    if (result.status === 'rejected' && result.reason === 'not_configured') {
      logger.warn('inbound-voice: transcription is not configured', {
        agentGroupId: group?.id,
        message: result.message,
      });
      const note = `[语音转录不可用] ${result.message}`;
      canonical.text = canonical.text && canonical.text.length > 0 ? `${canonical.text}\n\n${note}` : note;
      await echoToSource(canonical, `${VOICE_ECHO_PREFIX} ${result.message}`, deps, logger);
      return;
    }

    if (result.status !== 'ready') {
      logger.info('inbound-voice: transcription degraded (attachment passes through)', {
        reason: result.status === 'rejected' ? result.reason : 'timeout',
        message: result.status === 'rejected' ? result.message : undefined,
      });
      return;
    }

    const transcript = result.text.trim();
    if (transcript.length === 0) return;
    const block = `[语音转录 | ${formatDuration(result.durationSec)}] ${transcript}`;
    canonical.text = canonical.text && canonical.text.length > 0 ? `${canonical.text}\n\n${block}` : block;
    logger.debug?.('inbound-voice: transcript appended', {
      durationSec: Math.round(result.durationSec),
      cached: result.cached,
      chars: transcript.length,
    });

    await echoToSource(canonical, `${VOICE_ECHO_PREFIX} «${transcript}»`, deps, logger);
  } catch (err) {
    logger.warn('inbound-voice: transcription hook threw (degrading, wake unaffected)', { err });
  }
}

async function echoToSource(
  canonical: InboundVoiceMessage,
  text: string,
  deps: ApplyInboundVoiceTranscriptionDeps,
  logger: Pick<typeof log, 'warn'>,
): Promise<void> {
  try {
    const echo = deps.echo ?? defaultVoiceEchoSender;
    await echo({
      channelType: canonical.platform.channel_type,
      platformId: canonical.platform.platform_id,
      threadId: canonical.platform.thread_id,
      text,
    });
  } catch (err) {
    logger.warn('inbound-voice: transcript echo failed (degrading, wake unaffected)', { err });
  }
}

const defaultVoiceEchoSender: VoiceEchoSender = ({ channelType, platformId, threadId, text }) => {
  const adapter = getDeliveryAdapter();
  if (!adapter) return;
  void adapter
    .deliver(channelType, platformId, threadId, 'chat', JSON.stringify({ text }))
    .catch((err) => log.warn('inbound-voice: echo delivery failed (degrading)', { err }));
};

function firstAudioAttachmentBytes(
  attachments: readonly InboundAttachmentView[],
): { bytes: Buffer; extension?: string } | null {
  for (const att of attachments) {
    if (att.type !== 'audio') continue;
    const extension = extensionFor(att);
    if (att.local_path && isSafeExistingFile(att.local_path)) {
      try {
        return { bytes: fs.readFileSync(att.local_path), extension };
      } catch {}
    }
    if (typeof att.data === 'string' && att.data.length > 0) {
      const bytes = Buffer.from(att.data, 'base64');
      if (bytes.length > 0) return { bytes, extension };
    }
    return null;
  }
  return null;
}

function isSafeExistingFile(p: string): boolean {
  try {
    return path.isAbsolute(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function extensionFor(att: InboundAttachmentView): string | undefined {
  if (att.name) {
    const ext = path.extname(att.name);
    if (ext) return ext;
  }
  return undefined;
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

async function withTimeout(
  run: () => Promise<TranscribeLocalAudioResult>,
  timeoutMs: number,
): Promise<TranscribeLocalAudioResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<TranscribeLocalAudioResult>((resolve) => {
    timer = setTimeout(
      () => resolve({ status: 'rejected', reason: 'transcription_failed', message: `timeout after ${timeoutMs}ms` }),
      timeoutMs,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createInboundVoiceHook(readSetting: (key: string) => string | undefined): InboundHook {
  return {
    name: 'voice transcription',
    timeoutMs: null,
    async handle(content, context) {
      const message: InboundVoiceMessage = {
        text: content.text,
        attachments: context.attachments,
        platform: {
          channel_type: context.source.channelType,
          platform_id: context.source.platformId,
          thread_id: context.source.threadId,
          message_id: context.source.messageId,
        },
      };
      await applyInboundVoiceTranscription(message, getAgentGroup(context.agentGroupId), {
        env: { [VOICE_TRANSCRIPTION_ENV]: readSetting(VOICE_TRANSCRIPTION_ENV) },
      });
      return message.text === content.text ? undefined : { ...content, text: message.text };
    },
  };
}
