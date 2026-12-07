import { diffArrays, diffLines } from 'diff';

export interface DiffSegment {
  kind: 'same' | 'add' | 'del';
  text: string;
}

export type DiffHunk = { kind: 'context'; text: string } | { kind: 'change'; segments: DiffSegment[] };

export interface DiffStats {
  addedWords: number;
  deletedWords: number;
}

const TOKEN_RE = /[A-Za-z0-9]+|\s+|[^A-Za-z0-9\s]/gu;

export function tokenizeForWordDiff(text: string): string[] {
  return text.match(TOKEN_RE) ?? [];
}

function wordSegments(oldText: string, newText: string): DiffSegment[] {
  const parts = diffArrays(tokenizeForWordDiff(oldText), tokenizeForWordDiff(newText));
  const segments: DiffSegment[] = [];
  for (const part of parts) {
    const text = part.value.join('');
    if (text.length === 0) continue;
    const kind: DiffSegment['kind'] = part.added ? 'add' : part.removed ? 'del' : 'same';
    const last = segments[segments.length - 1];
    if (last && last.kind === kind) last.text += text;
    else segments.push({ kind, text });
  }
  return segments;
}

export function buildDiffHunks(oldText: string, newText: string): DiffHunk[] {
  const lineParts = diffLines(oldText, newText);
  const hunks: DiffHunk[] = [];
  let index = 0;
  while (index < lineParts.length) {
    const part = lineParts[index];
    if (!part.added && !part.removed) {
      hunks.push({ kind: 'context', text: part.value });
      index += 1;
      continue;
    }
    let removed = '';
    let added = '';
    while (index < lineParts.length && (lineParts[index].added || lineParts[index].removed)) {
      if (lineParts[index].removed) removed += lineParts[index].value;
      else added += lineParts[index].value;
      index += 1;
    }
    hunks.push({ kind: 'change', segments: wordSegments(removed, added) });
  }
  return hunks;
}

export function diffStats(hunks: DiffHunk[]): DiffStats {
  let addedWords = 0;
  let deletedWords = 0;
  for (const hunk of hunks) {
    if (hunk.kind !== 'change') continue;
    for (const segment of hunk.segments) {
      if (segment.kind === 'same') continue;
      const words = tokenizeForWordDiff(segment.text).filter((token) => !/^\s+$/.test(token)).length;
      if (segment.kind === 'add') addedWords += words;
      else deletedWords += words;
    }
  }
  return { addedWords, deletedWords };
}

export function hasChanges(hunks: DiffHunk[]): boolean {
  return hunks.some((hunk) => hunk.kind === 'change');
}
