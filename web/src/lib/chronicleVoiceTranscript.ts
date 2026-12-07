export type VoiceSpeaker = 'user' | 'assistant';

export interface VoiceTranscriptTurn {
  id: string;
  role: VoiceSpeaker;
  text: string;
  at: string;
}

interface OpenTurn {
  id: string;
  text: string;
  at: string;
}

export interface VoiceTranscriptAssembler {
  append: (role: VoiceSpeaker, delta: string) => void;
  complete: (role: VoiceSpeaker, text: string) => void;
  flush: (role?: VoiceSpeaker) => void;
}

const OTHER: Record<VoiceSpeaker, VoiceSpeaker> = { user: 'assistant', assistant: 'user' };

export function createVoiceTranscriptAssembler(options: {
  onTurn: (turn: VoiceTranscriptTurn) => void;
  now?: () => string;
  newId?: (role: VoiceSpeaker) => string;
}): VoiceTranscriptAssembler {
  const now = options.now ?? (() => new Date().toISOString());
  let seq = 0;
  const newId =
    options.newId ?? ((role: VoiceSpeaker) => `${role}-${Date.now().toString(36)}-${(seq += 1).toString(36)}`);
  const open: Partial<Record<VoiceSpeaker, OpenTurn>> = {};

  const flushRole = (role: VoiceSpeaker) => {
    const turn = open[role];
    delete open[role];
    const text = turn?.text.trim();
    if (turn && text) options.onTurn({ id: turn.id, role, text, at: turn.at });
  };

  const flush = (role?: VoiceSpeaker) => {
    if (role) {
      flushRole(role);
      return;
    }
    const pending = (['user', 'assistant'] as const)
      .filter((r) => open[r])
      .sort((a, b) => open[a]!.at.localeCompare(open[b]!.at));
    for (const r of pending) flushRole(r);
  };

  const append = (role: VoiceSpeaker, delta: string) => {
    if (!delta) return;
    flushRole(OTHER[role]);
    const turn = open[role];
    if (turn) turn.text += delta;
    else open[role] = { id: newId(role), text: delta, at: now() };
  };

  const complete = (role: VoiceSpeaker, text: string) => {
    const turn = open[role];
    delete open[role];
    const finalText = text.trim() || turn?.text.trim() || '';
    if (!finalText) return;
    options.onTurn({ id: turn?.id ?? newId(role), role, text: finalText, at: turn?.at ?? now() });
  };

  return { append, complete, flush };
}

function stringField(msg: Record<string, unknown>, key: string): string {
  const value = msg[key];
  return typeof value === 'string' ? value : '';
}

export function applyOpenAiTranscriptEvent(assembler: VoiceTranscriptAssembler, msg: Record<string, unknown>): boolean {
  switch (msg.type) {
    case 'session.input_transcript.delta':
      assembler.append('user', stringField(msg, 'delta'));
      return true;
    case 'session.output_transcript.delta':
      assembler.append('assistant', stringField(msg, 'delta'));
      return true;
    case 'conversation.item.input_audio_transcription.completed':
      assembler.complete('user', stringField(msg, 'transcript'));
      return true;
    case 'response.output_audio_transcript.done':
    case 'response.audio_transcript.done':
      assembler.complete('assistant', stringField(msg, 'transcript'));
      return true;
    default:
      return false;
  }
}

export function applyGeminiTranscriptContent(
  assembler: VoiceTranscriptAssembler,
  serverContent: Record<string, unknown> | undefined,
): void {
  if (!serverContent) return;
  const inText = (serverContent.inputTranscription as { text?: unknown } | undefined)?.text;
  if (typeof inText === 'string') assembler.append('user', inText);
  const outText = (serverContent.outputTranscription as { text?: unknown } | undefined)?.text;
  if (typeof outText === 'string') assembler.append('assistant', outText);
  if (serverContent.turnComplete === true || serverContent.interrupted === true) assembler.flush();
}
