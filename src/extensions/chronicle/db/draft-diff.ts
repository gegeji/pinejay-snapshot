import { createHash } from 'node:crypto';

import { diffChars, diffLines, lineDiff } from 'diff';

export const DRAFT_CHANGE_KINDS = ['typo', 'correction', 'addition'] as const;
export type DraftChangeKind = (typeof DRAFT_CHANGE_KINDS)[number];

export interface DraftHunk {
  key: string;
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
  oldText: string;
  newText: string;
  contextBefore: string;
  contextAfter: string;
}

const MERGE_GAP_CHARS = 8;
const MAX_CHAR_DIFF_CHARS = 6_000;
const MAX_CHAR_EDIT_LENGTH = 400;
const MAX_LINE_EDIT_LENGTH = 4_000;
const CONTEXT_CHARS = 40;
const SHORT_EDIT_CHARS = 2;

type Edit = Pick<DraftHunk, 'oldStart' | 'oldEnd' | 'newStart' | 'newEnd'>;

function trimmedEdit(oldText: string, newText: string, oldBase: number, newBase: number): Edit {
  let head = 0;
  const limit = Math.min(oldText.length, newText.length);
  while (head < limit && oldText[head] === newText[head]) head += 1;
  if (head > 0 && /[\ud800-\udbff]/.test(oldText[head - 1]!)) head -= 1;
  let tail = 0;
  while (tail < limit - head && oldText[oldText.length - 1 - tail] === newText[newText.length - 1 - tail]) tail += 1;
  if (tail > 0 && /[\udc00-\udfff]/.test(oldText[oldText.length - tail]!)) tail -= 1;
  return {
    oldStart: oldBase + head,
    oldEnd: oldBase + oldText.length - tail,
    newStart: newBase + head,
    newEnd: newBase + newText.length - tail,
  };
}

function refineBlock(oldText: string, newText: string, oldBase: number, newBase: number): Edit[] {
  if (!oldText || !newText || oldText.length + newText.length > MAX_CHAR_DIFF_CHARS) {
    return [trimmedEdit(oldText, newText, oldBase, newBase)];
  }
  const edits: Edit[] = [];
  let oldPos = oldBase;
  let newPos = newBase;
  const parts = diffChars(oldText, newText, { maxEditLength: MAX_CHAR_EDIT_LENGTH });
  if (!parts) return [trimmedEdit(oldText, newText, oldBase, newBase)];
  for (const part of parts) {
    const length = part.value.length;
    if (!part.added && !part.removed) {
      oldPos += length;
      newPos += length;
      continue;
    }
    const last = edits[edits.length - 1];
    const edit =
      last && oldPos - last.oldEnd < MERGE_GAP_CHARS
        ? last
        : { oldStart: oldPos, oldEnd: oldPos, newStart: newPos, newEnd: newPos };
    if (edit !== last) edits.push(edit);
    if (part.removed) oldPos += length;
    else newPos += length;
    edit.oldEnd = oldPos;
    edit.newEnd = newPos;
  }
  return edits;
}

function canSkipLineSearch(oldText: string, newText: string): boolean {
  if (oldText.length + newText.length < MAX_LINE_EDIT_LENGTH) return false;
  const oldLines = lineDiff.tokenize(oldText, {});
  const newLines = lineDiff.tokenize(newText, {});
  const total = oldLines.length + newLines.length;
  if (total < MAX_LINE_EDIT_LENGTH) return false;

  const remaining = new Map<string, number>();
  for (const line of oldLines) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  let matches = 0;
  for (const line of newLines) {
    const count = remaining.get(line) ?? 0;
    if (count > 0) {
      remaining.set(line, count - 1);
      matches++;
    }
  }
  const minimumEdits = total - 2 * matches;
  return matches === 0 || minimumEdits > MAX_LINE_EDIT_LENGTH;
}

export function computeDraftHunks(oldText: string, newText: string): DraftHunk[] {
  if (oldText === newText) return [];
  const edits: Edit[] = [];
  const lineChanges = canSkipLineSearch(oldText, newText)
    ? undefined
    : diffLines(oldText, newText, { maxEditLength: MAX_LINE_EDIT_LENGTH });
  const parts = lineChanges ?? [
    { value: oldText, removed: true, added: false, count: 1 },
    { value: newText, added: true, removed: false, count: 1 },
  ];
  let oldPos = 0;
  let newPos = 0;
  let removed = '';
  let added = '';
  const flush = () => {
    if (removed || added) {
      edits.push(...refineBlock(removed, added, oldPos - removed.length, newPos - added.length));
    }
    removed = '';
    added = '';
  };
  for (const part of parts) {
    if (part.removed) {
      removed += part.value;
      oldPos += part.value.length;
    } else if (part.added) {
      added += part.value;
      newPos += part.value.length;
    } else {
      flush();
      oldPos += part.value.length;
      newPos += part.value.length;
    }
  }
  flush();

  const seen = new Map<string, number>();
  return edits.map((edit) => {
    const changedOld = oldText.slice(edit.oldStart, edit.oldEnd);
    const changedNew = newText.slice(edit.newStart, edit.newEnd);
    const hash = createHash('sha256').update(`${changedOld}\0${changedNew}`).digest('hex').slice(0, 12);
    const repeat = seen.get(hash) ?? 0;
    seen.set(hash, repeat + 1);
    const lineBefore = newText.slice(0, edit.newStart).split('\n').pop() ?? '';
    const lineAfter = newText.slice(edit.newEnd).split('\n')[0] ?? '';
    return {
      ...edit,
      key: repeat === 0 ? hash : `${hash}-${repeat}`,
      oldText: changedOld,
      newText: changedNew,
      contextBefore: lineBefore.slice(-CONTEXT_CHARS),
      contextAfter: lineAfter.slice(0, CONTEXT_CHARS),
    };
  });
}

export function defaultDraftChangeKind(hunk: Pick<DraftHunk, 'oldText' | 'newText'>): DraftChangeKind | null {
  if (wordsOnly(hunk.oldText) === wordsOnly(hunk.newText)) return 'typo';
  if (!hunk.oldText.trim()) return 'addition';
  if (hunk.oldText.length <= SHORT_EDIT_CHARS && hunk.newText.length <= SHORT_EDIT_CHARS && hunk.newText) return null;
  return 'correction';
}

const PROSE_PUNCTUATION = /[\s，。、；：？！“”‘’「」『』（）《》〈〉【】…—,;:?!"'()[\]]/gu;

function wordsOnly(text: string): string {
  return text.replace(PROSE_PUNCTUATION, '');
}
