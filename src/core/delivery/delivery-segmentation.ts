import { type ChannelLengthUnit } from '../../shared/channels/adapter.js';

export function measureChannelLength(text: string, unit: ChannelLengthUnit): number {
  switch (unit) {
    case 'utf16':
      return text.length;
    case 'codepoint':
      return Array.from(text).length;
    case 'utf8-byte':
      return Buffer.byteLength(text, 'utf8');
  }
}

function isMarkdownTableRow(line: string): boolean {
  const t = line.trim();
  return t.startsWith('|') && t.endsWith('|') && t.length > 1;
}

function splitIntoAtomicBlocks(text: string): string[] {
  const lines = text.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  const flush = (): void => {
    if (current.length > 0) {
      blocks.push(current.join('\n'));
      current = [];
    }
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      flush();
      const fence: string[] = [line];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) {
        fence.push(lines[i]!);
        i++;
      }
      if (i < lines.length) {
        fence.push(lines[i]!);
        i++;
      }
      blocks.push(fence.join('\n'));
      continue;
    }
    if (isMarkdownTableRow(line)) {
      flush();
      const table: string[] = [];
      while (i < lines.length && isMarkdownTableRow(lines[i]!)) {
        table.push(lines[i]!);
        i++;
      }
      blocks.push(table.join('\n'));
      continue;
    }
    if (line.trim() === '') {
      flush();
      i++;
      continue;
    }
    current.push(line);
    i++;
  }
  flush();
  return blocks;
}

function hardCutByUnit(text: string, maxLength: number, unit: ChannelLengthUnit): string[] {
  if (unit === 'utf16') {
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += maxLength) chunks.push(text.slice(i, i + maxLength));
    return chunks;
  }
  if (unit === 'codepoint') {
    const codepoints = Array.from(text);
    const chunks: string[] = [];
    for (let i = 0; i < codepoints.length; i += maxLength) chunks.push(codepoints.slice(i, i + maxLength).join(''));
    return chunks;
  }
  const codepoints = Array.from(text);
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const cp of codepoints) {
    const cpBytes = Buffer.byteLength(cp, 'utf8');
    if (currentBytes + cpBytes > maxLength && current) {
      chunks.push(current);
      current = '';
      currentBytes = 0;
    }
    current += cp;
    currentBytes += cpBytes;
  }
  if (current) chunks.push(current);
  return chunks;
}

function splitOversizedBlock(block: string, maxLength: number, unit: ChannelLengthUnit): string[] {
  const lines = block.split('\n');
  const chunks: string[] = [];
  let current = '';
  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line;
    if (measureChannelLength(candidate, unit) <= maxLength) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = '';
    }
    if (measureChannelLength(line, unit) > maxLength) {
      chunks.push(...hardCutByUnit(line, maxLength, unit));
    } else {
      current = line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export function splitMarkdownForDelivery(text: string, maxLength: number, unit: ChannelLengthUnit = 'utf16'): string[] {
  if (maxLength <= 0) return [text];
  if (measureChannelLength(text, unit) <= maxLength) return [text];

  const blocks = splitIntoAtomicBlocks(text).filter((b) => b.length > 0);
  const chunks: string[] = [];
  let current = '';
  for (const block of blocks) {
    if (measureChannelLength(block, unit) > maxLength) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      chunks.push(...splitOversizedBlock(block, maxLength, unit));
      continue;
    }
    const candidate = current ? `${current}\n\n${block}` : block;
    if (measureChannelLength(candidate, unit) <= maxLength) {
      current = candidate;
    } else {
      if (current) chunks.push(current);
      current = block;
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [text];
}

export function extractSplittableText(content: Record<string, unknown>): string | null {
  if (content.operation || content.type === 'ask_question' || content.inline_keyboard) return null;
  if (typeof content.markdown === 'string' && content.markdown.length > 0) return content.markdown;
  if (typeof content.text === 'string' && content.text.length > 0) return content.text;
  return null;
}
