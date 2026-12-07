export const WINDOW_MAX_REPLIES = 40;
export const MAX_REPLY_MATERIAL = 8000;
export const MAX_QUESTION_MATERIAL = 4000;
export const FALLBACK_MATERIAL = 3000;

export interface MaterialTurn {
  readonly dir: 'in' | 'out';
  readonly text: string;
}

export interface PhraseNeedles {
  readonly expression: string;
  readonly requestedExpression?: string;
  readonly matchedText?: string;
  readonly quote?: string;
}

export interface CheckMaterial {
  readonly question: string;
  readonly reply: string;
  readonly picked: 'paragraphs' | 'opening' | 'none';
  readonly replies: number;
}

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
}

export function paragraphsOf(text: string): string[] {
  const blocks = text
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (blocks.length > 1) return blocks;
  return text
    .split(/\n/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function mentions(paragraph: string, needles: PhraseNeedles): boolean {
  const p = normalize(paragraph);
  const forms = [needles.expression, needles.requestedExpression, needles.matchedText]
    .filter((form): form is string => !!form && !!form.trim())
    .map((form) => normalize(form).trim());
  if (forms.some((form) => form && p.includes(form))) return true;
  const quote = needles.quote ? normalize(needles.quote).trim().slice(0, 40) : '';
  if (quote.length >= 12 && p.includes(quote)) return true;
  for (const form of forms) {
    const words = form.split(/[\s-]+/).filter((word) => word.length >= 3);
    if (words.length >= 2 && words.every((word) => p.includes(word))) return true;
    if (!/\s/.test(form) && [...form].length >= 4 && p.includes([...form].slice(0, -2).join(''))) return true;
  }
  return false;
}

interface Piece {
  readonly message: number;
  readonly index: number;
  readonly text: string;
  readonly label: string;
}

function render(pieces: readonly Piece[]): string {
  const sorted = [...pieces].sort((a, b) => a.message - b.message || a.index - b.index);
  return sorted
    .map((piece, i) => {
      const previous = sorted[i - 1];
      const head =
        !previous || previous.message !== piece.message
          ? `[${piece.label}]\n`
          : previous.index + 1 !== piece.index
            ? '[\u2026]\n'
            : '';
      return `${head}${piece.text}`;
    })
    .join('\n\n');
}

function around(paragraph: string, needles: PhraseNeedles, max: number): string {
  if (paragraph.length <= max) return paragraph;
  const lower = paragraph.normalize('NFKC').toLowerCase();
  const at = [needles.matchedText, needles.expression, needles.requestedExpression]
    .filter((form): form is string => !!form && !!form.trim())
    .map((form) => lower.indexOf(form.normalize('NFKC').toLowerCase().trim()))
    .find((index) => index >= 0);
  const start = Math.max(0, Math.min((at ?? 0) - Math.floor(max / 3), paragraph.length - max));
  return `${start > 0 ? '[cut] ' : ''}${paragraph.slice(start, start + max)}${start + max < paragraph.length ? ' [cut]' : ''}`;
}

function pick(
  messages: readonly { label: string; text: string }[],
  needles: PhraseNeedles,
  limit: number,
): string | null {
  const core: Piece[] = [];
  const neighbours: Piece[] = [];
  messages.forEach((message, m) => {
    const paragraphs = paragraphsOf(message.text);
    const hits = paragraphs.map((paragraph) => mentions(paragraph, needles));
    const seen = new Set<number>();
    hits.forEach((hit, i) => {
      if (!hit) return;
      core.push({ message: m, index: i, text: paragraphs[i]!, label: message.label });
      seen.add(i);
    });
    hits.forEach((hit, i) => {
      if (!hit) return;
      for (const j of [i - 1, i + 1]) {
        if (j < 0 || j >= paragraphs.length || seen.has(j) || hits[j]) continue;
        seen.add(j);
        neighbours.push({ message: m, index: j, text: paragraphs[j]!, label: message.label });
      }
    });
  });
  if (core.length === 0) return null;
  const chosen: Piece[] = [];
  for (const piece of core) {
    const room = limit - render(chosen).length - piece.label.length - 8;
    if (room < 200) break;
    chosen.push({ ...piece, text: around(piece.text, needles, room) });
  }
  for (const piece of neighbours) {
    const next = [...chosen, piece];
    if (render(next).length <= limit) chosen.push(piece);
  }
  return render(chosen);
}

function opening(messages: readonly { label: string; text: string }[], limit: number): string {
  const all = messages.map((message) => `[${message.label}]\n${message.text}`).join('\n\n');
  return all.length <= limit ? all : `${all.slice(0, limit)}\n[cut]`;
}

export function checkMaterial(turns: readonly MaterialTurn[], askedAt: number, needles: PhraseNeedles): CheckMaterial {
  const questionTurns: MaterialTurn[] = [];
  let at = askedAt;
  while (at < turns.length && turns[at]!.dir === 'in') questionTurns.push(turns[at++]!);
  const questions = questionTurns.map((turn, i) => ({
    label: i === 0 ? 'the question' : `the user's next message ${i}`,
    text: turn.text,
  }));
  const joinedQuestion = questions.map((message) => message.text).join('\n\n');
  const question =
    joinedQuestion.length <= MAX_QUESTION_MATERIAL
      ? joinedQuestion
      : (pick(questions, needles, MAX_QUESTION_MATERIAL) ?? opening(questions, MAX_QUESTION_MATERIAL));

  const replies: { label: string; text: string }[] = [];
  let laterUser = 0;
  for (const turn of turns.slice(at)) {
    if (replies.length >= WINDOW_MAX_REPLIES) break;
    if (turn.dir === 'in') {
      laterUser += 1;
      continue;
    }
    replies.push({
      label: `assistant message ${replies.length + 1} after the question${laterUser ? `, after ${laterUser} more user message(s)` : ''}`,
      text: turn.text,
    });
  }
  if (replies.length === 0) return { question, reply: '', picked: 'none', replies: 0 };
  const picked = pick(replies, needles, MAX_REPLY_MATERIAL);
  return picked
    ? { question, reply: picked, picked: 'paragraphs', replies: replies.length }
    : { question, reply: opening(replies, FALLBACK_MATERIAL), picked: 'opening', replies: replies.length };
}

export function windowTurns<T extends { readonly dir: 'in' | 'out' }>(
  turns: readonly T[],
  askedAt: number,
  textOf: (turn: T) => string,
): MaterialTurn[] {
  const window: MaterialTurn[] = [];
  let replies = 0;
  for (const turn of turns.slice(askedAt)) {
    if (turn.dir === 'out' && replies++ >= WINDOW_MAX_REPLIES) break;
    window.push({ dir: turn.dir, text: textOf(turn) });
  }
  return window;
}
