import * as legacyTs from 'typescript-eslint-compiler';

const DUPLICATE_SOURCE_ROOTS = ['src/', 'container/agent-runner/src/', 'web/src/'] as const;

const DUPLICATE_MIN_TOKENS = 150;

const DUPLICATE_SIMILARITY = 0.85;

const SHINGLE_TOKENS = 8;
const SOURCE_EXTENSIONS = /\.(?:ts|tsx|mts|cts)$/;
const COPY_GUARD_TEST = /(?:^|\/)[^/]+-(?:parity|mirror)\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SYNC_SCRIPT = /^scripts\/sync-[^/]+$/;
const SOURCE_TREE_REFERENCE = /(?:^|[^A-Za-z0-9_.-])(?:container\/agent-runner\/src|web\/src|src)\/[A-Za-z0-9_.-]/m;

export interface DuplicateSourcePair {
  files: [string, string];
  similarity: number;
}

function isCopyGuardTest(file: string): boolean {
  return COPY_GUARD_TEST.test(file);
}

function isCodeSyncScript(file: string, text: string): boolean {
  return SYNC_SCRIPT.test(file) && SOURCE_TREE_REFERENCE.test(text);
}

function isDuplicateCandidate(file: string): boolean {
  if (!SOURCE_EXTENSIONS.test(file) || /\.d\.[cm]?ts$/.test(file)) return false;
  if (/(?:^|\/)__fixtures__\//.test(file)) return false;
  return DUPLICATE_SOURCE_ROOTS.some((root) => file.startsWith(root));
}

function codeTokens(file: string, text: string): string[] {
  const scanner = legacyTs.createScanner(
    legacyTs.ScriptTarget.Latest,
    true,
    file.endsWith('x') ? legacyTs.LanguageVariant.JSX : legacyTs.LanguageVariant.Standard,
    text,
  );
  const all: Array<{ text: string; string: boolean; lineStart: boolean }> = [];
  for (let token = scanner.scan(); token !== legacyTs.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    all.push({
      text: scanner.getTokenText(),
      string: token === legacyTs.SyntaxKind.StringLiteral,
      lineStart: scanner.hasPrecedingLineBreak(),
    });
  }
  const tokens: string[] = [];
  for (let index = 0; index < all.length; index++) {
    const end = moduleStatementEnd(all, index);
    if (end === null) tokens.push(all[index].text);
    else index = end;
  }
  return tokens;
}

function moduleStatementEnd(
  tokens: ReadonlyArray<{ text: string; string: boolean; lineStart: boolean }>,
  index: number,
): number | null {
  const at = (offset: number): string | undefined => tokens[index + offset]?.text;
  const previous = at(-1);
  if (index > 0 && !tokens[index].lineStart && previous !== ';' && previous !== '}') return null;
  const isImport = at(0) === 'import' && at(1) !== '(' && at(1) !== '.';
  const isReExport =
    at(0) === 'export' && (at(1) === '*' || at(1) === '{' || (at(1) === 'type' && (at(2) === '*' || at(2) === '{')));
  if (!isImport && !isReExport) return null;
  for (let cursor = index + 1; cursor < tokens.length; cursor++) {
    const token = tokens[cursor];
    if (token.text === ';') return null;
    if (!token.string) continue;
    if (isReExport && tokens[cursor - 1]?.text !== 'from') return null;
    let last = cursor;
    if (tokens[last + 1]?.text === ')') last++;
    if (tokens[last + 1]?.text === ';') last++;
    return last;
  }
  return null;
}

function shingles(tokens: readonly string[], ids: Map<string, number>): Set<number> {
  const interned = tokens.map((token) => {
    let id = ids.get(token);
    if (id === undefined) {
      id = ids.size + 1;
      ids.set(token, id);
    }
    return id;
  });
  const result = new Set<number>();
  for (let index = 0; index + SHINGLE_TOKENS <= interned.length; index++) {
    let high = 0x811c9dc5;
    let low = 0x01000193;
    for (let offset = 0; offset < SHINGLE_TOKENS; offset++) {
      const id = interned[index + offset];
      high = Math.imul(high ^ id, 0x01000193) >>> 0;
      low = Math.imul(low ^ (id * 31 + offset), 0x5bd1e995) >>> 0;
    }
    result.add(high * 0x100000 + (low & 0xfffff));
  }
  return result;
}

function findDuplicateSources(files: ReadonlyArray<{ file: string; text: string }>): DuplicateSourcePair[] {
  const ids = new Map<string, number>();
  const entries: Array<{ file: string; windows: Set<number> }> = [];
  for (const { file, text } of files) {
    if (!isDuplicateCandidate(file)) continue;
    const tokens = codeTokens(file, text);
    if (tokens.length < DUPLICATE_MIN_TOKENS) continue;
    entries.push({ file, windows: shingles(tokens, ids) });
  }
  const holders = new Map<number, number[]>();
  entries.forEach((entry, index) => {
    for (const window of entry.windows) {
      const list = holders.get(window);
      if (list) list.push(index);
      else holders.set(window, [index]);
    }
  });
  const pairs: DuplicateSourcePair[] = [];
  entries.forEach((entry, index) => {
    const shared = new Map<number, number>();
    for (const window of entry.windows) {
      for (const other of holders.get(window) ?? []) {
        if (other > index) shared.set(other, (shared.get(other) ?? 0) + 1);
      }
    }
    for (const [other, count] of shared) {
      const union = entry.windows.size + entries[other].windows.size - count;
      const similarity = union === 0 ? 0 : count / union;
      if (similarity < DUPLICATE_SIMILARITY) continue;
      const pair = [entry.file, entries[other].file].sort() as [string, string];
      pairs.push({ files: pair, similarity: Math.floor(similarity * 100) / 100 });
    }
  });
  return pairs.sort((a, b) => a.files.join('\u0000').localeCompare(b.files.join('\u0000'), 'en'));
}

export interface SourceCopyIssue {
  code: 'copy-guard-test' | 'code-sync-script' | 'duplicate-source';
  message: string;
}

export function evaluateSourceCopies(
  trackedFiles: readonly string[],
  fileText: (file: string) => string | null,
): { issues: SourceCopyIssue[]; duplicates: DuplicateSourcePair[] } {
  const issues: SourceCopyIssue[] = [];
  const sources: Array<{ file: string; text: string }> = [];
  for (const file of trackedFiles) {
    if (isCopyGuardTest(file)) {
      issues.push({
        code: 'copy-guard-test',
        message: `${file} compares two copies of code; keep one copy in src/shared/contracts/shared/ and import it`,
      });
    }
    const wanted = SYNC_SCRIPT.test(file) || isDuplicateCandidate(file);
    const text = wanted ? fileText(file) : null;
    if (text === null) continue;
    if (isCodeSyncScript(file, text)) {
      issues.push({
        code: 'code-sync-script',
        message: `${file} copies source between trees; import the one copy instead`,
      });
    }
    if (isDuplicateCandidate(file)) sources.push({ file, text });
  }
  const duplicates = findDuplicateSources(sources);
  for (const pair of duplicates) {
    issues.push({
      code: 'duplicate-source',
      message: `${pair.files[0]} and ${pair.files[1]} are ${Math.round(pair.similarity * 100)}% the same code; keep one and import it`,
    });
  }
  return { issues, duplicates };
}
