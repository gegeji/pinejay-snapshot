import { describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/db/agent-groups.js', () => ({ getAgentGroup: () => undefined }));

import {
  applyInboundVoiceTranscription,
  createInboundVoiceHook,
  type InboundVoiceTranscriber,
} from './inbound-voice.js';
import type { CanonicalInboundEnvelope, CanonicalAttachment } from '../../shared/channels/canonical-message.js';
import type { AgentGroup } from '../../shared/types.js';
import type { TranscribeLocalAudioResult } from './lib.js';

function envelope(attachments: CanonicalAttachment[], text = 'original'): CanonicalInboundEnvelope {
  return {
    schema: 'nanoclaw.inbound.v1',
    platform: {
      channel_type: 'telegram',
      platform_id: 'chat-1',
      thread_id: null,
      message_id: 'm1',
      timestamp: '2026-07-02T00:00:00.000Z',
    },
    sender: { user_id: 'u1', display_name: 'Alice', is_bot: false },
    text,
    attachments,
    diagnostics: [],
  };
}

const audioAttachment = (over: Partial<CanonicalAttachment> = {}): CanonicalAttachment => ({
  type: 'audio',
  status: 'available',
  name: 'voice.ogg',
  data: Buffer.from('audio-bytes').toString('base64'),
  ...over,
});

const ready = (
  over: Partial<Extract<TranscribeLocalAudioResult, { status: 'ready' }>> = {},
): TranscribeLocalAudioResult => ({
  status: 'ready',
  text: 'hello world',
  durationSec: 42,
  cached: false,
  ...over,
});

const group = (over: Partial<AgentGroup> = {}): AgentGroup =>
  ({
    id: 'g1',
    name: 'G',
    folder: 'g1',
    created_at: '2026-07-02T00:00:00.000Z',
    ...over,
  }) as AgentGroup;

const storedRow = (voiceColumns: Record<string, unknown>): AgentGroup =>
  ({ ...group(), ...voiceColumns }) as AgentGroup;

const silentLogger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() };

describe('applyInboundVoiceTranscription', () => {
  it('appends the transcript with a m:ss header and preserves the audio attachment', async () => {
    const canonical = envelope([audioAttachment()]);
    const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready());

    await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger });

    expect(canonical.text).toBe('original\n\n[语音转录 | 0:42] hello world');
    expect(canonical.attachments).toHaveLength(1);
    expect(canonical.attachments[0].type).toBe('audio');
  });

  it('formats minutes and seconds (185s → 3:05)', async () => {
    const canonical = envelope([audioAttachment()], '');
    const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready({ durationSec: 185, text: 'long note' }));

    await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger });

    expect(canonical.text).toBe('[语音转录 | 3:05] long note');
  });

  it('does nothing when there is no audio attachment', async () => {
    const canonical = envelope([{ type: 'image', status: 'available', name: 'p.png', data: 'x' }]);
    const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready());

    await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger });

    expect(canonical.text).toBe('original');
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('respects the global kill switch NANOCLAW_VOICE_TRANSCRIPTION=0', async () => {
    const canonical = envelope([audioAttachment()]);
    const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready());

    await applyInboundVoiceTranscription(canonical, group(), {
      transcribe,
      env: { NANOCLAW_VOICE_TRANSCRIPTION: '0' },
      logger: silentLogger,
    });

    expect(canonical.text).toBe('original');
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('transcribes with a 180-second limit and automatic language detection', async () => {
    const canonical = envelope([audioAttachment({ name: 'note.m4a' })]);
    const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready());

    await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger });

    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ maxDurationSec: 180, language: null, fileExtension: '.m4a' }),
    );
  });

  it.each([
    ['without voice columns', group()],
    [
      'with the column defaults',
      storedRow({
        voice_transcription_enabled: 1,
        voice_echo_transcript: 1,
        voice_max_duration_sec: 180,
        voice_language: null,
      }),
    ],
    [
      'with every voice column NULL',
      storedRow({
        voice_transcription_enabled: null,
        voice_echo_transcript: null,
        voice_max_duration_sec: null,
        voice_language: null,
      }),
    ],
    [
      'with hand-edited voice columns',
      storedRow({
        voice_transcription_enabled: 0,
        voice_echo_transcript: 0,
        voice_max_duration_sec: 30,
        voice_language: 'ja',
      }),
    ],
  ])('an agent %s transcribes, echoes and injects the same way', async (_label, agentGroup) => {
    const canonical = envelope([audioAttachment()]);
    const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready());
    const echo = vi.fn();

    await applyInboundVoiceTranscription(canonical, agentGroup, { transcribe, env: {}, logger: silentLogger, echo });

    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe).toHaveBeenCalledWith(expect.objectContaining({ maxDurationSec: 180, language: null }));
    expect(canonical.text).toBe('original\n\n[语音转录 | 0:42] hello world');
    expect(echo).toHaveBeenCalledTimes(1);
    expect(echo).toHaveBeenCalledWith({
      channelType: 'telegram',
      platformId: 'chat-1',
      threadId: null,
      text: '🎧 «hello world»',
    });
  });

  it('degrades (no append, no throw) when transcription is rejected', async () => {
    const canonical = envelope([audioAttachment()]);
    const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ({
      status: 'rejected',
      reason: 'duration_limit',
      message: '240s exceeds 180s',
    }));

    await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger });

    expect(canonical.text).toBe('original');
  });

  it('degrades (no append, no throw) when the transcriber throws', async () => {
    const canonical = envelope([audioAttachment()]);
    const transcribe = vi.fn<InboundVoiceTranscriber>(async () => {
      throw new Error('boom');
    });

    await expect(
      applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger }),
    ).resolves.toBeUndefined();
    expect(canonical.text).toBe('original');
  });

  it('degrades on timeout without blocking the wake (never-resolving transcription)', async () => {
    const canonical = envelope([audioAttachment()]);
    const transcribe = vi.fn<InboundVoiceTranscriber>(() => new Promise<TranscribeLocalAudioResult>(() => {}));

    await applyInboundVoiceTranscription(canonical, group(), {
      transcribe,
      env: {},
      timeoutMs: 5,
      logger: silentLogger,
    });

    expect(canonical.text).toBe('original');
  });

  it('appends transparently on a content-hash cache hit (cached:true)', async () => {
    const canonical = envelope([audioAttachment()]);
    const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready({ cached: true }));

    await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger });

    expect(canonical.text).toBe('original\n\n[语音转录 | 0:42] hello world');
  });

  describe('on a Host without transcription credentials', () => {
    it('tells the agent and the user that transcription is unavailable', async () => {
      const canonical = envelope([audioAttachment()]);
      const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ({
        status: 'rejected',
        reason: 'not_configured',
        message: 'no service account',
      }));
      const echo = vi.fn();

      await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger, echo });

      expect(canonical.text).toBe('original\n\n[语音转录不可用] no service account');
      expect(canonical.attachments).toHaveLength(1);
      expect(echo).toHaveBeenCalledWith(
        expect.objectContaining({ platformId: 'chat-1', text: '🎧 no service account' }),
      );
    });

    it('stays silent for messages without audio', async () => {
      const canonical = envelope([]);
      const transcribe = vi.fn<InboundVoiceTranscriber>();
      const echo = vi.fn();

      await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger, echo });

      expect(canonical.text).toBe('original');
      expect(transcribe).not.toHaveBeenCalled();
      expect(echo).not.toHaveBeenCalled();
    });
  });

  describe('transcript echo', () => {
    it('echoes 🎧 «transcript» back to the source channel/thread', async () => {
      const canonical = envelope([audioAttachment()]);
      const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready());
      const echo = vi.fn();

      await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger, echo });

      expect(echo).toHaveBeenCalledTimes(1);
      expect(echo).toHaveBeenCalledWith({
        channelType: 'telegram',
        platformId: 'chat-1',
        threadId: null,
        text: '🎧 «hello world»',
      });
      expect(canonical.text).toBe('original\n\n[语音转录 | 0:42] hello world');
    });

    it('targets the exact platform_id + thread the voice arrived on', async () => {
      const canonical = envelope([audioAttachment()]);
      canonical.platform.platform_id = 'chat-77';
      canonical.platform.thread_id = 'topic-9';
      const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready({ text: 'in a thread' }));
      const echo = vi.fn();

      await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger, echo });

      expect(echo).toHaveBeenCalledWith(
        expect.objectContaining({ platformId: 'chat-77', threadId: 'topic-9', text: '🎧 «in a thread»' }),
      );
    });

    it('does not echo when there is no audio attachment', async () => {
      const canonical = envelope([{ type: 'image', status: 'available', name: 'p.png', data: 'x' }]);
      const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready());
      const echo = vi.fn();

      await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger, echo });

      expect(echo).not.toHaveBeenCalled();
    });

    it('does not echo when transcription degrades (no transcript to confirm)', async () => {
      const canonical = envelope([audioAttachment()]);
      const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ({
        status: 'rejected',
        reason: 'duration_limit',
        message: '240s exceeds 180s',
      }));
      const echo = vi.fn();

      await applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger, echo });

      expect(echo).not.toHaveBeenCalled();
      expect(canonical.text).toBe('original');
    });

    it('swallows a synchronous echo-send throw (does not propagate, injection preserved)', async () => {
      const canonical = envelope([audioAttachment()]);
      const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready());
      const echo = vi.fn(() => {
        throw new Error('adapter down');
      });

      await expect(
        applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger, echo }),
      ).resolves.toBeUndefined();
      expect(echo).toHaveBeenCalledTimes(1);
      expect(canonical.text).toBe('original\n\n[语音转录 | 0:42] hello world');
    });

    it('swallows a rejected echo promise (async send failure never reaches the router)', async () => {
      const canonical = envelope([audioAttachment()]);
      const transcribe = vi.fn<InboundVoiceTranscriber>(async () => ready());
      const echo = vi.fn(async () => {
        throw new Error('send failed');
      });

      await expect(
        applyInboundVoiceTranscription(canonical, group(), { transcribe, env: {}, logger: silentLogger, echo }),
      ).resolves.toBeUndefined();
      expect(canonical.text).toBe('original\n\n[语音转录 | 0:42] hello world');
    });
  });
});

describe('createInboundVoiceHook', () => {
  const context = {
    agentGroupId: 'missing-group',
    sessionId: 's1',
    messageId: 'm1',
    source: { channelType: 'telegram', platformId: 'chat-1', threadId: null, messageId: 'm1' },
  };
  const content = { text: 'original', hints: {}, documents: [] };

  it('keeps a message without an audio attachment', async () => {
    const hook = createInboundVoiceHook(() => undefined);
    expect(hook.timeoutMs).toBeNull();
    expect(await hook.handle(content, { ...context, attachments: [] })).toBeUndefined();
  });

  it('reads the kill switch through the settings reader', async () => {
    const readSetting = vi.fn(() => '0');
    const hook = createInboundVoiceHook(readSetting);
    expect(await hook.handle(content, { ...context, attachments: [audioAttachment()] })).toBeUndefined();
    expect(readSetting).toHaveBeenCalledWith('NANOCLAW_VOICE_TRANSCRIPTION');
  });
});
