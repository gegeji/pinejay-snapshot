import fs from 'node:fs';
import path from 'node:path';

import { getCurrentTurn } from '../../core/db/current-turn.js';
import { mintIdempotentOutboundId, writeMessageOutIdempotent } from '../../core/db/messages-out.js';
import { newId } from '@shared/ids.js';
import { openOutboundPath, resolveRouting } from './core.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';

const MAX_SOURCE_CHARS = 24_000;

const TRUNCATION_NOTICE =
  'This document is longer than I can read in one message. The reading above stops partway through — ask me to continue for the rest.';

const MAX_TURNS = 60;
const MAX_SPEAKERS = 6;

const TTS_UNAVAILABLE_ENV = 'NANOCLAW_TTS_UNAVAILABLE';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

const turnSchema = z.object({
  speaker: z
    .string()
    .describe('Who is talking. Identical labels share a voice; different labels get different voices.'),
  text: z.string().describe('Only the words this speaker says. No role label, no stage note.'),
  style: z
    .string()
    .optional()
    .describe('Optional delivery for this line in a short phrase, e.g. "puzzled" or "proud, warm".'),
});

type TurnArg = z.infer<typeof turnSchema>;

function normalizeTurns(raw: TurnArg[] | undefined): { turns: TurnArg[] } | { error: string } | null {
  if (raw === undefined) return null;
  if (raw.length === 0) return { error: '`turns` must be a non-empty array' };
  if (raw.length > MAX_TURNS) return { error: `too many turns (${raw.length} > ${MAX_TURNS})` };
  const turns: TurnArg[] = [];
  for (const entry of raw) {
    const speaker = entry.speaker.trim();
    const text = entry.text.trim();
    if (!speaker || !text) return { error: 'each turn needs a non-empty `speaker` and `text`' };
    const turn: TurnArg = { speaker, text };
    if (entry.style?.trim()) turn.style = entry.style.trim();
    turns.push(turn);
  }
  const speakers = new Set(turns.map((t) => t.speaker));
  if (speakers.size > MAX_SPEAKERS) return { error: `too many speakers (${speakers.size} > ${MAX_SPEAKERS})` };
  return { turns };
}

const sendVoiceInput = z.object({
  text: z
    .string()
    .optional()
    .describe('What to say, in plain spoken text. Optional if `source_file` or `turns` is given.'),
  source_file: z
    .string()
    .optional()
    .describe(
      'Path (relative to /workspace/agent/ or absolute under /workspace) of a file to read aloud VERBATIM. The host speaks its full contents. Combined with `text`, `text` is spoken first as a lead-in.',
    ),
  mode: z
    .enum(['standard', 'expressive'])
    .optional()
    .describe(
      "Default `standard`. Use `expressive` ONLY when the user's latest message explicitly asks for an emotional, acted or expressive reading. It costs more and is read in a different voice.",
    ),
  style: z
    .string()
    .optional()
    .describe(
      'Expressive mode only: how to deliver the whole message, in a short natural-language phrase, e.g. "softly, with a smile" or "excited, fast-paced". Use what the user asked for.',
    ),
  turns: z
    .array(turnSchema)
    .optional()
    .describe(
      'For a DIALOGUE the user asked you to act out (always read expressively), pass the lines here INSTEAD of `text`. Each speaker gets their own voice. Put the name in `speaker` and only the spoken words in `text`, or the label itself gets read aloud.',
    ),
  to: z.string().optional().describe('Destination name. Optional if you have only one.'),
});

export type SendVoiceInput = z.infer<typeof sendVoiceInput>;

export const sendVoiceMessage = defineTool({
  name: 'send_voice_message',
  description:
    'Reply with a SPOKEN voice message (text-to-speech) instead of text. Use when the user asks for a voice/audio reply. The host synthesizes it with a fixed natural voice and sends a voice note (Telegram only; elsewhere it falls back to text). To read a long document/article aloud, pass `source_file` (a path in your workspace) instead of pasting the text. Set `mode: "expressive"` ONLY when the user\'s latest message explicitly asks for an emotional, acted or expressive reading; otherwise omit it. For a DIALOGUE the user asked you to act out, pass `turns` — each speaker gets their own voice; never put "Teacher:" labels inside `text`. See the voice-reply skill.',
  input: sendVoiceInput,
  handler: (input) => sendVoice(input),
});

export interface VoiceSourceDirs {
  root: string;
  workspace: string;
}

const CONTAINER_VOICE_SOURCE_DIRS: VoiceSourceDirs = { root: '/workspace', workspace: '/workspace/agent' };

export async function sendVoice(args: SendVoiceInput, dirs: VoiceSourceDirs = CONTAINER_VOICE_SOURCE_DIRS) {
  const unavailable = process.env[TTS_UNAVAILABLE_ENV];
  if (unavailable) return err(`Voice replies are not available on this host: ${unavailable}`);
  const routing = resolveRouting(args.to);
  if ('error' in routing) return err(routing.error);

  const preface = args.text?.trim() ?? '';

  let fileText = '';
  const sourceFile = args.source_file?.trim() ?? '';
  if (sourceFile) {
    const resolved = path.isAbsolute(sourceFile) ? path.resolve(sourceFile) : path.resolve(dirs.workspace, sourceFile);
    if (resolved !== dirs.root && !resolved.startsWith(`${dirs.root}/`)) {
      return err(`source_file must be inside your workspace (${dirs.workspace}/...): ${sourceFile}`);
    }
    const opened = openOutboundPath('send_voice_message', sourceFile, dirs.workspace);
    if ('verdict' in opened) {
      log(`send_voice_message: blocked sensitive-path access — ${opened.verdict.reason}`);
      return err(opened.verdict.stopReason);
    }
    if ('error' in opened) {
      if (opened.error === 'not-found') return err(`source_file not found: ${sourceFile}`);
      return err(`could not read source_file: ${sourceFile}`);
    }
    try {
      fileText = fs.readFileSync(opened.fd, 'utf8').trim();
    } catch {
      return err(`could not read source_file: ${sourceFile}`);
    } finally {
      fs.closeSync(opened.fd);
    }
    if (!fileText) return err(`source_file is empty: ${sourceFile}`);
  }
  const sourceFileChars = fileText.length;
  const truncated = fileText.length > MAX_SOURCE_CHARS;
  if (truncated) {
    log(
      `send_voice_message: source_file ${sourceFile} is ${sourceFileChars} chars; speaking first ${MAX_SOURCE_CHARS}`,
    );
    fileText = fileText.slice(0, MAX_SOURCE_CHARS);
  }

  const dialogue = normalizeTurns(args.turns);
  if (dialogue && 'error' in dialogue) return err(dialogue.error);

  const text = dialogue
    ? dialogue.turns.map((t) => t.text).join('\n')
    : [preface, fileText, truncated ? TRUNCATION_NOTICE : ''].filter(Boolean).join('\n\n');
  if (!text) return err('provide `text`, `source_file`, or `turns`');

  const voiceReply: Record<string, unknown> = {};
  if (args.mode === 'expressive') voiceReply.mode = 'expressive';
  if (dialogue) voiceReply.turns = dialogue.turns;
  if (args.style?.trim()) voiceReply.style = args.style.trim();

  const row = {
    in_reply_to: getCurrentTurn()?.inReplyTo ?? null,
    kind: 'chat',
    platform_id: routing.platform_id,
    channel_type: routing.channel_type,
    thread_id: routing.thread_id,
    content: JSON.stringify({ text, voice_reply: voiceReply }),
  };
  const { seq } = writeMessageOutIdempotent({ ...row, id: mintIdempotentOutboundId(row) ?? newId('msg') });

  const expressive = voiceReply.mode === 'expressive' || Boolean(dialogue);
  const source = dialogue
    ? ` (${dialogue.turns.length} turns, ${new Set(dialogue.turns.map((t) => t.speaker)).size} speakers)`
    : sourceFile
      ? ` (${sourceFileChars} chars from ${sourceFile}${truncated ? `, TRUNCATED to first ${MAX_SOURCE_CHARS}` : ''})`
      : '';
  log(`send_voice_message: #${seq} → ${routing.resolvedName}${source}${expressive ? ' [expressive]' : ''}`);
  return ok(
    `Voice reply queued to ${routing.resolvedName} (id: ${seq})${source}. The host will synthesize and send it${expressive ? ' in the expressive voice' : ''}.`,
  );
}

registerModuleTools('voice', 'tts', [sendVoiceMessage]);
