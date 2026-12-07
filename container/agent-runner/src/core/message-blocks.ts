export type ResultSegment = { kind: 'text'; text: string } | { kind: 'block'; to: string; body: string; open: boolean };

const CLOSING_TAG = '</message>';
const OPEN_BLOCK_RE = /<message\s+to="([^"]+)"\s*>/;

export interface ParseMessageBlocksOptions {
  includeOpenBlock?: boolean;
}

export function parseMessageBlocks(text: string, options: ParseMessageBlocksOptions = {}): ResultSegment[] {
  const messageRe = /<message\s+to="([^"]+)"\s*>([\s\S]*?)<\/message>/g;
  const segments: ResultSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = messageRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: 'text', text: text.slice(lastIndex, match.index) });
    }
    segments.push({ kind: 'block', to: match[1], body: match[2].trim(), open: false });
    lastIndex = messageRe.lastIndex;
  }

  const rest = text.slice(lastIndex);
  if (options.includeOpenBlock) {
    const opening = OPEN_BLOCK_RE.exec(rest);
    if (opening) {
      if (opening.index > 0) segments.push({ kind: 'text', text: rest.slice(0, opening.index) });
      const body = withoutPartialClosingTag(rest.slice(opening.index + opening[0].length));
      segments.push({ kind: 'block', to: opening[1], body: body.trim(), open: true });
      return segments;
    }
  }
  if (rest) segments.push({ kind: 'text', text: rest });
  return segments;
}

function withoutPartialClosingTag(body: string): string {
  for (let length = Math.min(body.length, CLOSING_TAG.length - 1); length > 0; length--) {
    if (CLOSING_TAG.startsWith(body.slice(body.length - length))) return body.slice(0, body.length - length);
  }
  return body;
}
