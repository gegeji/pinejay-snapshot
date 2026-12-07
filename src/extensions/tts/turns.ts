import { cleanTextForSpeech } from './text.js';

export interface SpeechTurn {
  speaker: string;
  text: string;
  style?: string;
}

export const MAX_TURNS = 60;
export const MAX_SPEAKERS = 6;

export const SPEAKER_CHANGE_GAP_SEC = 0.35;
export const SAME_SPEAKER_GAP_SEC = 0.15;

export function normalizeTurns(raw: unknown): SpeechTurn[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const turns: SpeechTurn[] = [];
  for (const entry of raw.slice(0, MAX_TURNS)) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const speaker = typeof obj.speaker === 'string' ? obj.speaker.trim() : '';
    const text = typeof obj.text === 'string' ? cleanTextForSpeech(obj.text) : '';
    if (!speaker || !text) continue;
    const turn: SpeechTurn = { speaker, text };
    if (typeof obj.style === 'string' && obj.style.trim()) turn.style = obj.style.trim();
    turns.push(turn);
  }
  if (turns.length === 0) return null;
  if (uniqueSpeakers(turns).length > MAX_SPEAKERS) return null;
  return turns;
}

export function uniqueSpeakers(turns: readonly SpeechTurn[]): string[] {
  return [...new Set(turns.map((turn) => turn.speaker))];
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function assignSpeakerVoices(speakers: readonly string[], voices: readonly string[]): Map<string, string> {
  const cast = new Map<string, string>();
  if (voices.length === 0) return cast;
  const taken = new Set<number>();
  for (const speaker of speakers) {
    let slot = fnv1a(speaker) % voices.length;
    if (taken.size < voices.length) {
      while (taken.has(slot)) slot = (slot + 1) % voices.length;
    }
    taken.add(slot);
    cast.set(speaker, voices[slot]!);
  }
  return cast;
}

export function planTurnGaps(turns: readonly SpeechTurn[]): number[] {
  return turns.map((turn, i) =>
    i === 0 ? 0 : turn.speaker === turns[i - 1]!.speaker ? SAME_SPEAKER_GAP_SEC : SPEAKER_CHANGE_GAP_SEC,
  );
}
