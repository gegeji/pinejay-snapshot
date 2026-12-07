export const TELEGRAM_RICH_MAX_CODEPOINTS = 32768;

export interface CompiledTelegramRichMessage {
  markdown: string;
  plainMarkdown: string | null;
  fallbackHtml: string;
  codepoints: number;
  mediaFallbackMarkdown: string | null;
  mediaFallbackPlainMarkdown: string | null;
  mediaFallbackHtml: string | null;
  mediaFallbackCodepoints: number | null;
}

export interface TelegramRemoteMediaFallback {
  markdown: string;
  changed: boolean;
}

function isEscaped(source: string, index: number): boolean {
  let slashCount = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i -= 1) slashCount += 1;
  return slashCount % 2 === 1;
}

function markRange(mask: Uint8Array, start: number, end: number): void {
  mask.fill(1, start, end);
}

function protectedCodeMask(source: string): Uint8Array {
  const mask = new Uint8Array(source.length);
  let i = 0;
  let lineStart = true;

  while (i < source.length) {
    if (lineStart) {
      const lineEnd = source.indexOf('\n', i);
      const end = lineEnd === -1 ? source.length : lineEnd;
      const line = source.slice(i, end);
      const opener = line.match(/^( {0,3})(`{3,}|~{3,})/);
      if (opener) {
        const fence = opener[2]!;
        const fenceChar = fence[0]!;
        const minLength = fence.length;
        let blockEnd = lineEnd === -1 ? source.length : lineEnd + 1;
        let cursor = blockEnd;
        while (cursor < source.length) {
          const nextEndIndex = source.indexOf('\n', cursor);
          const nextEnd = nextEndIndex === -1 ? source.length : nextEndIndex;
          const nextLine = source.slice(cursor, nextEnd);
          const closing = nextLine.match(new RegExp(`^ {0,3}(${fenceChar === '`' ? '`' : '~'}{${minLength},})\\s*$`));
          blockEnd = nextEndIndex === -1 ? source.length : nextEndIndex + 1;
          if (closing) break;
          cursor = blockEnd;
        }
        markRange(mask, i, blockEnd);
        i = blockEnd;
        lineStart = true;
        continue;
      }
    }

    if (source[i] === '`' && !isEscaped(source, i)) {
      let run = 1;
      while (source[i + run] === '`') run += 1;
      const delimiter = '`'.repeat(run);
      const close = source.indexOf(delimiter, i + run);
      if (close !== -1) {
        markRange(mask, i, close + run);
        const protectedText = source.slice(i, close + run);
        lineStart = protectedText.endsWith('\n');
        i = close + run;
        continue;
      }
    }

    lineStart = source[i] === '\n';
    i += 1;
  }

  return mask;
}

function findUnprotectedClose(source: string, mask: Uint8Array, start: number, close: string): number {
  for (let i = start; i <= source.length - close.length; i += 1) {
    if (mask[i] || isEscaped(source, i)) continue;
    if (source.startsWith(close, i)) return i;
  }
  return -1;
}

export function normalizeTelegramMathDelimiters(source: string): string {
  const mask = protectedCodeMask(source);
  let output = '';
  let cursor = 0;

  while (cursor < source.length) {
    if (!mask[cursor] && !isEscaped(source, cursor)) {
      const opener = source.startsWith('\\(', cursor)
        ? { close: '\\)', replacement: '$' }
        : source.startsWith('\\[', cursor)
          ? { close: '\\]', replacement: '$$' }
          : null;
      if (opener) {
        const closeAt = findUnprotectedClose(source, mask, cursor + 2, opener.close);
        if (closeAt !== -1) {
          output += opener.replacement;
          output += source.slice(cursor + 2, closeAt);
          output += opener.replacement;
          cursor = closeAt + 2;
          continue;
        }
      }
    }
    output += source[cursor];
    cursor += 1;
  }

  return output;
}

function isPlainInlineArithmetic(source: string): boolean {
  if (!source.trim()) return false;
  const readable = source.replaceAll('\\%', '%');
  return /^[0-9\s.,+\-\u2212*\u00d7/\u00f7=\u2248<>\u2264\u2265\u2260:;()[\]{}%]+$/u.test(readable);
}

function findInlineDollarClose(source: string, mask: Uint8Array, start: number): number {
  for (let i = start; i < source.length; i += 1) {
    if (mask[i] || source[i] !== '$' || isEscaped(source, i)) continue;
    if (source[i - 1] === '$' || source[i + 1] === '$') continue;
    return i;
  }
  return -1;
}

export function flattenTelegramPlainInlineArithmetic(source: string): string {
  const mask = protectedCodeMask(source);
  let output = '';
  let cursor = 0;

  while (cursor < source.length) {
    const isInlineOpen =
      !mask[cursor] &&
      source[cursor] === '$' &&
      !isEscaped(source, cursor) &&
      source[cursor - 1] !== '$' &&
      source[cursor + 1] !== '$';
    if (isInlineOpen) {
      const closeAt = findInlineDollarClose(source, mask, cursor + 1);
      if (closeAt !== -1) {
        const body = source.slice(cursor + 1, closeAt);
        if (isPlainInlineArithmetic(body) && !/[0-9]/u.test(source[closeAt + 1] ?? '')) {
          output += body.replaceAll('\\%', '%');
          cursor = closeAt + 1;
          continue;
        }
      }
    }
    output += source[cursor];
    cursor += 1;
  }

  return output;
}

const DETAILS_BLOCK =
  /<details(?:\s[^>]*)?>\s*(?:<summary(?:\s[^>]*)?>((?:(?!<\/summary>|<details[\s>])[\s\S])*?)<\/summary>)?((?:(?!<details[\s>])[\s\S])*?)<\/details>/giu;
const EXPANDABLE_QUOTE = /<blockquote\s+expandable(?:\s[^>]*)?>([\s\S]*?)<\/blockquote>/giu;

function htmlQuoteToMarkdownLines(inner: string): string {
  const text = inner
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<cite(?:\s[^>]*)?>([\s\S]*?)<\/cite>/giu, (_m, credit: string) => `\n— ${credit.trim()}`)
    .replace(/<\/?(?:b|strong)>/giu, '**')
    .replace(/<\/?(?:i|em)>/giu, '*')
    .replace(/<[^>]+>/gu, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
  return text
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .trim()
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

export function degradeTelegramRichBlocks(source: string): string {
  if (!/<details[\s>]|<blockquote\s+expandable/iu.test(source)) return source;
  let current = source;
  for (let pass = 0; pass < 16; pass += 1) {
    const mask = protectedCodeMask(current);
    let changed = false;
    const rewrite = (pattern: RegExp, replace: (match: RegExpExecArray) => string): void => {
      pattern.lastIndex = 0;
      let out = '';
      let cursor = 0;
      for (let match = pattern.exec(current); match; match = pattern.exec(current)) {
        if (mask[match.index]) continue;
        out += current.slice(cursor, match.index) + replace(match);
        cursor = match.index + match[0].length;
        changed = true;
      }
      current = out + current.slice(cursor);
    };
    rewrite(DETAILS_BLOCK, (match) => {
      const summary = (match[1] ?? '').trim();
      const body = (match[2] ?? '').trim();
      const heading = summary ? `**${summary}**` : '';
      return [heading, body].filter(Boolean).join('\n\n');
    });
    if (changed) continue;
    rewrite(EXPANDABLE_QUOTE, (match) => htmlQuoteToMarkdownLines(match[1] ?? ''));
    if (!changed) break;
  }
  return current;
}

function splitTableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;
  const cells: string[] = [];
  let cell = '';
  let escaped = false;
  for (const ch of trimmed.slice(1)) {
    if (escaped) {
      cell += `\\${ch}`;
      escaped = false;
    } else if (ch === '\\') escaped = true;
    else if (ch === '|') {
      cells.push(cell.trim());
      cell = '';
    } else cell += ch;
  }
  if (escaped) cell += '\\';
  if (cell.trim()) cells.push(cell.trim());
  return cells;
}

type TableAlign = 'left' | 'center' | 'right' | null;

function tableAlignments(cells: string[]): TableAlign[] | null {
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/u.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : null);
  }
  return aligns;
}

function tableCellToHtml(cell: string): string | null {
  if (/[<>]|!\[|\[[^\]]*\]\(|\[\^/u.test(cell)) return null;
  const stash: string[] = [];
  const keep = (html: string): string => {
    stash.push(html);
    return `\uE000${stash.length - 1}\uE000`;
  };
  const escapeText = (text: string): string => text.replaceAll('&', '&amp;');
  let work = cell
    .replace(/(`+)([^`]+?)\1/gu, (_m, _t: string, code: string) => keep(`<code>${escapeText(code)}</code>`))
    .replace(/\$\$?([^$]+?)\$\$?/gu, (_m, math: string) => keep(`<tg-math>${escapeText(math)}</tg-math>`));
  work = escapeText(work)
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/gu, '<b>$1</b>')
    .replace(/(?<![*\w])\*(?=[^\s*])([^*]+?)(?<=[^\s*])\*(?![*\w])/gu, '<i>$1</i>')
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/gu, '<s>$1</s>')
    .replace(/==(?=\S)(.+?)(?<=\S)==/gu, '<mark>$1</mark>');
  work = work.replace(/\\([\\`*_{}[\]()#+\-.!|$~=])/gu, '$1');
  if (/[*_~]{2}|\\/u.test(work.replace(/\uE000\d+\uE000/gu, ''))) return null;
  return work.replace(/\uE000(\d+)\uE000/gu, (_m, i: string) => stash[Number(i)]!);
}

function renderCompactTable(header: string[], aligns: TableAlign[], rows: string[][]): string | null {
  const width = header.length;
  const build = (tag: 'th' | 'td', cells: string[]): string | null => {
    const out: string[] = [];
    for (let i = 0; i < width; i += 1) {
      const html = tableCellToHtml(cells[i] ?? '');
      if (html === null) return null;
      const align = aligns[i];
      out.push(`<${tag}${align ? ` align="${align}"` : ''}>${html}</${tag}>`);
    }
    return `<tr>${out.join('')}</tr>`;
  };
  const lines: string[] = [];
  const head = build('th', header);
  if (head === null) return null;
  lines.push(head);
  for (const row of rows) {
    const html = build('td', row);
    if (html === null) return null;
    lines.push(html);
  }
  return `<table compact>\n${lines.join('\n')}\n</table>`;
}

export function compactTelegramTables(source: string): string {
  if (!source.includes('|')) return source;
  const mask = protectedCodeMask(source);
  const lines = source.split('\n');
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const header = !mask[offsets[i]!] && /^ {0,3}\|/u.test(lines[i]!) ? splitTableCells(lines[i]!) : null;
    const aligns =
      header && i + 1 < lines.length && !mask[offsets[i + 1]!]
        ? tableAlignments(splitTableCells(lines[i + 1]!) ?? [])
        : null;
    if (header && aligns && aligns.length === header.length) {
      const rows: string[][] = [];
      let end = i + 2;
      while (end < lines.length && !mask[offsets[end]!] && /^ {0,3}\|/u.test(lines[end]!)) {
        rows.push(splitTableCells(lines[end]!) ?? []);
        end += 1;
      }
      const html = renderCompactTable(header, aligns, rows);
      if (html !== null) {
        out.push(html);
        i = end;
        continue;
      }
    }
    out.push(lines[i]!);
    i += 1;
  }
  return out.join('\n');
}

export function escapeTelegramRichHtml(source: string): string {
  return source.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeMarkdownLinkLabel(source: string): string {
  return source.replace(/([\\[\]])/gu, '\\$1');
}

function mediaLink(label: string | undefined, title: string | undefined, url: string): string {
  const readableLabel = label?.trim() || title?.trim() || 'Media';
  return `[${escapeMarkdownLinkLabel(readableLabel)}](${url})`;
}

function htmlMediaAttributes(source: string): { src?: string; alt?: string; title?: string } {
  const attributes: { src?: string; alt?: string; title?: string } = {};
  const attributePattern = /(?:^|\s)(src|alt|title)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu;
  for (const match of source.matchAll(attributePattern)) {
    const key = match[1]!.toLowerCase() as 'src' | 'alt' | 'title';
    attributes[key] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attributes;
}

function replaceRemoteMediaLine(line: string): { replacement: string | null; changed: boolean } {
  if (/^\s*<\/?tg-(?:collage|slideshow)>\s*$/iu.test(line)) {
    return { replacement: null, changed: true };
  }

  const markdownImage = line.match(
    /^(\s*)!\[([^\]]*)\]\(\s*(https?:\/\/[^)\s]+)(?:\s+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?\s*\)(\s*)$/iu,
  );
  if (markdownImage) {
    const [, indent, alt, url, doubleTitle, singleTitle, parenthesizedTitle, trailing] = markdownImage;
    return {
      replacement: `${indent}${mediaLink(alt, doubleTitle ?? singleTitle ?? parenthesizedTitle, url!)}${trailing}`,
      changed: true,
    };
  }

  const htmlMedia = line.match(/^(\s*)<(img|video|audio)\b([^>]*)>(?:\s*<\/\2\s*>)?(\s*)$/iu);
  if (htmlMedia) {
    const [, indent, , rawAttributes, trailing] = htmlMedia;
    const attributes = htmlMediaAttributes(rawAttributes!);
    if (attributes.src && /^https?:\/\//iu.test(attributes.src)) {
      return {
        replacement: `${indent}${mediaLink(attributes.alt, attributes.title, attributes.src)}${trailing}`,
        changed: true,
      };
    }
  }

  return { replacement: line, changed: false };
}

export function replaceTelegramRemoteMediaWithLinks(source: string): TelegramRemoteMediaFallback {
  const mask = protectedCodeMask(source);
  let markdown = '';
  let changed = false;
  let offset = 0;

  while (offset < source.length) {
    const newlineAt = source.indexOf('\n', offset);
    const lineEnd = newlineAt === -1 ? source.length : newlineAt;
    const line = source.slice(offset, lineEnd);
    let protectedLine = false;
    for (let i = offset; i < lineEnd; i += 1) {
      if (mask[i]) {
        protectedLine = true;
        break;
      }
    }

    const transformed = protectedLine ? { replacement: line, changed: false } : replaceRemoteMediaLine(line);
    changed ||= transformed.changed;
    if (transformed.replacement !== null) {
      markdown += transformed.replacement;
      if (newlineAt !== -1) markdown += '\n';
    }
    offset = newlineAt === -1 ? source.length : newlineAt + 1;
  }

  return { markdown, changed };
}

export interface CompileTelegramRichOptions {
  compactTables?: boolean;
}

export function compileTelegramRichMarkdown(
  source: string,
  options: CompileTelegramRichOptions = {},
): CompiledTelegramRichMessage {
  const base = flattenTelegramPlainInlineArithmetic(normalizeTelegramMathDelimiters(source));
  const compact = options.compactTables === true ? compactTelegramTables : (text: string) => text;
  const markdown = compact(base);
  const plain = degradeTelegramRichBlocks(base);
  const mediaFallback = replaceTelegramRemoteMediaWithLinks(base);
  const mediaFallbackMarkdown = mediaFallback.changed ? compact(mediaFallback.markdown) : null;
  const mediaPlain = mediaFallback.changed ? degradeTelegramRichBlocks(mediaFallback.markdown) : null;
  return {
    markdown,
    plainMarkdown: plain === markdown ? null : plain,
    fallbackHtml: escapeTelegramRichHtml(plain),
    codepoints: Array.from(markdown).length,
    mediaFallbackMarkdown,
    mediaFallbackPlainMarkdown: mediaPlain === null || mediaPlain === mediaFallbackMarkdown ? null : mediaPlain,
    mediaFallbackHtml: mediaPlain === null ? null : escapeTelegramRichHtml(mediaPlain),
    mediaFallbackCodepoints: mediaFallbackMarkdown === null ? null : Array.from(mediaFallbackMarkdown).length,
  };
}

export function isTelegramRichMediaRejection(reason: string): boolean {
  return /\bRICH_MESSAGE_(?:[A-Z0-9]+_)*NO_MEDIA_FOUND\b/iu.test(reason);
}

export function isTelegramRichFormattingRejection(reason: string): boolean {
  return /RICH_MESSAGE_|rich message|parse|URL_INVALID/i.test(reason);
}
