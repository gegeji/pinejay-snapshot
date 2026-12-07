import type { TtsLanguage } from './config.js';

export function extractTextForTts(kind: string, content: Record<string, unknown>): string | null {
  if (kind !== 'chat') return null;
  if (content.operation || content.type || content.inline_keyboard) return null;

  const raw = typeof content.markdown === 'string' ? content.markdown : content.text;
  if (typeof raw !== 'string') return null;

  const cleaned = cleanTextForSpeech(raw);
  return cleaned || null;
}

const NAV_LINE = /^(structure|content|unknown|menu|section menu|main menu|next|previous)$/i;

const CONTROL_MARKUP = /<\|[^|<>]*\|>/g;

export function cleanTextForSpeech(input: string): string {
  return input
    .replace(/\r\n/g, '\n')
    .replace(CONTROL_MARKUP, ' ')
    .replace(/```[\s\S]*?```/g, ' code omitted ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^>\s?/gm, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[*-]\s+/gm, '')
    .replace(/[|■►▶▷·]/g, '\n')
    .replace(/(^|\n)([A-Za-z])\n(?=[a-z])/g, '$1$2')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !NAV_LINE.test(line))
    .join('\n')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const SENTENCE_BOUNDARY = '。．.!！?？;；…';
const CLAUSE_BOUNDARY = '，,、：:）)】]」』';
const SPACE_BOUNDARY = ' ';

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function segmentTextByBytes(text: string, maxBytes: number): string[] {
  const limit = Math.max(4, Math.floor(maxBytes));
  let rest = text.trim();
  if (!rest) return [];

  const segments: string[] = [];
  while (utf8Bytes(rest) > limit) {
    const cut = chooseCut(rest, prefixFittingBytes(rest, limit));
    const head = rest.slice(0, cut).trim();
    if (head) segments.push(head);
    rest = rest.slice(cut).trim();
  }
  if (rest) segments.push(rest);
  return segments;
}

function prefixFittingBytes(text: string, maxBytes: number): number {
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.codePointAt(i)!;
    const width = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes + width > maxBytes) break;
    bytes += width;
    i += code >= 0x10000 ? 2 : 1;
  }
  return Math.max(1, i);
}

function chooseCut(rest: string, limit: number): number {
  const window = rest.slice(0, limit);
  const minCut = Math.max(1, Math.floor(limit / 2));
  for (const boundary of [SENTENCE_BOUNDARY, CLAUSE_BOUNDARY, SPACE_BOUNDARY]) {
    const idx = lastBoundary(window, boundary);
    if (idx >= minCut) return idx;
  }

  const space = lastBoundary(window, SPACE_BOUNDARY);
  if (space > 0) return space;

  const code = rest.charCodeAt(limit - 1);
  const splitsSurrogatePair = code >= 0xd800 && code <= 0xdbff;
  return Math.max(1, splitsSurrogatePair ? limit - 1 : limit);
}

function lastBoundary(window: string, boundaryChars: string): number {
  for (let i = window.length - 1; i >= 0; i--) {
    if (boundaryChars.includes(window[i]!)) return i + 1;
  }
  return -1;
}

const KANA = /[぀-ヿㇰ-ㇿｦ-ﾟ]/u;
const HAN = /[㐀-鿿豈-﫿]/u;

export function detectLanguage(text: string): TtsLanguage {
  let kana = 0;
  let han = 0;
  let letters = 0;
  for (const ch of text) {
    if (KANA.test(ch)) {
      kana++;
      letters++;
    } else if (HAN.test(ch)) {
      han++;
      letters++;
    } else if (/\p{L}/u.test(ch)) {
      letters++;
    }
  }
  if (letters === 0) return 'en';
  const cjk = kana + han;
  if (cjk / letters < 0.3) return 'en';
  return kana / cjk >= 0.1 ? 'ja' : 'zh';
}

export const LANGUAGE_CODES: Readonly<Record<TtsLanguage, string>> = {
  zh: 'cmn-CN',
  ja: 'ja-JP',
  en: 'en-US',
};
