import { unknownToolEffectsFor } from './db/effects.js';
import type { MessageInRow } from './db/messages-in.js';
import { getChatOutboundForInboundIds } from './db/messages-out.js';

const MAX_LISTED = 5;
const MAX_EXCERPT_CHARS = 200;

export function buildReplayNotice(batch: MessageInRow[]): string {
  const maxTries = batch.reduce((acc, m) => Math.max(acc, m.tries ?? 0), 0);
  if (maxTries <= 0) return '';

  let priorLines = '';
  try {
    const prior = getChatOutboundForInboundIds(batch.map((m) => m.id));
    if (prior.length > 0) {
      const listed = prior
        .slice(0, MAX_LISTED)
        .map((p) => `- ${excerpt(p.text)}`)
        .join('\n');
      const omitted = prior.length > MAX_LISTED ? `\n(${prior.length - MAX_LISTED} more not shown)` : '';
      priorLines =
        `\nMessages the crashed attempt already wrote (possibly already delivered to the user):\n` + listed + omitted;
    }
  } catch {}

  let unknownLines = '';
  try {
    const unknown = unknownToolEffectsFor(batch.map((m) => m.id));
    if (unknown.length > 0) {
      const listed = unknown
        .slice(0, MAX_LISTED)
        .map((effect) => `- ${effect.name} (started ${effect.startedAt})`)
        .join('\n');
      const omitted = unknown.length > MAX_LISTED ? `\n(${unknown.length - MAX_LISTED} more not shown)` : '';
      unknownLines =
        `\nTool calls the crashed attempt started whose outcome is unknown (they may have run; check before repeating):\n` +
        listed +
        omitted;
    }
  } catch {}

  return (
    `<replay_notice>\n` +
    `This batch is a RETRY (attempt ${maxTries + 1}) — a previous attempt crashed mid-turn.` +
    priorLines +
    unknownLines +
    `\nDo not repeat side effects the crashed attempt already completed (messages sent, commands run, ` +
    `external writes). Sending identical text to the same destination is deduplicated automatically; ` +
    `prefer completing the remaining work over restarting from scratch.\n` +
    `</replay_notice>\n\n`
  );
}

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_EXCERPT_CHARS ? `${flat.slice(0, MAX_EXCERPT_CHARS)}…` : flat;
}
