import { describe, expect, it } from 'vitest';

import {
  applyGeminiTranscriptContent,
  applyOpenAiTranscriptEvent,
  createVoiceTranscriptAssembler,
  type VoiceTranscriptTurn,
} from './chronicleVoiceTranscript';

function setup() {
  const turns: VoiceTranscriptTurn[] = [];
  let clock = 0;
  let ids = 0;
  const assembler = createVoiceTranscriptAssembler({
    onTurn: (turn) => turns.push(turn),
    now: () => `2026-12-03T10:00:${String((clock += 1)).padStart(2, '0')}.000Z`,
    newId: (role) => `${role}-${(ids += 1)}`,
  });
  return { assembler, turns };
}

describe('voice transcript assembly', () => {
  it('joins GPT-Live transcript deltas into one turn per speaker and closes a turn when the other side speaks', () => {
    const { assembler, turns } = setup();
    const events = [
      { type: 'session.input_transcript.delta', delta: '今天和示例小满' },
      { type: 'session.input_transcript.delta', delta: '去上木工课了' },
      { type: 'session.output_transcript.delta', delta: '听起来不错，' },
      { type: 'session.output_transcript.delta', delta: '做了个什么？' },
      { type: 'session.input_transcript.delta', delta: '小板凳' },
    ];
    for (const event of events) expect(applyOpenAiTranscriptEvent(assembler, event)).toBe(true);

    expect(turns.map((t) => [t.role, t.text])).toEqual([
      ['user', '今天和示例小满去上木工课了'],
      ['assistant', '听起来不错，做了个什么？'],
    ]);

    assembler.flush();
    expect(turns.at(-1)).toMatchObject({ role: 'user', text: '小板凳' });
    expect(new Set(turns.map((t) => t.id)).size).toBe(3);
  });

  it('keeps the time of the first delta so turns sort in speaking order', () => {
    const { assembler, turns } = setup();
    applyOpenAiTranscriptEvent(assembler, { type: 'session.input_transcript.delta', delta: '我' });
    applyOpenAiTranscriptEvent(assembler, { type: 'session.input_transcript.delta', delta: '回来了' });
    assembler.flush('user');
    expect(turns[0].at).toBe('2026-12-03T10:00:01.000Z');
  });

  it('records GPT Realtime completed transcripts once each', () => {
    const { assembler, turns } = setup();
    applyOpenAiTranscriptEvent(assembler, {
      type: 'response.output_audio_transcript.done',
      transcript: '你好，今天想聊什么？',
    });
    applyOpenAiTranscriptEvent(assembler, {
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '说说周末',
    });
    assembler.flush();
    expect(turns.map((t) => [t.role, t.text])).toEqual([
      ['assistant', '你好，今天想聊什么？'],
      ['user', '说说周末'],
    ]);
  });

  it('ignores unrelated events', () => {
    const { assembler, turns } = setup();
    expect(applyOpenAiTranscriptEvent(assembler, { type: 'session.started' })).toBe(false);
    assembler.flush();
    expect(turns).toEqual([]);
  });

  it('joins Gemini transcription fragments until the turn completes', () => {
    const { assembler, turns } = setup();
    applyGeminiTranscriptContent(assembler, { inputTranscription: { text: '周六' } });
    applyGeminiTranscriptContent(assembler, { inputTranscription: { text: '去了姑姑家' } });
    applyGeminiTranscriptContent(assembler, { outputTranscription: { text: '姑姑最近' } });
    applyGeminiTranscriptContent(assembler, { outputTranscription: { text: '还好吗？' }, turnComplete: true });
    expect(turns.map((t) => [t.role, t.text])).toEqual([
      ['user', '周六去了姑姑家'],
      ['assistant', '姑姑最近还好吗？'],
    ]);
  });
});
