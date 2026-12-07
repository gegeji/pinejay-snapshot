import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type WordbankSourceRef =
  | { readonly kind: 'library'; readonly path: string; readonly n: number }
  | { readonly kind: 'conversation'; readonly sessionId: string; readonly dir: 'in' | 'out'; readonly seq: number };

export interface WordbankConversation {
  readonly sessionId: string;
  readonly epoch: number;
  readonly seq: number;
}

export type WordbankOrigin = 'discussion' | 'word' | 'backfill';

export interface WordbankEntry {
  readonly id: string;
  readonly created_at: string;
  readonly expression: string;
  readonly requested_expression: string;
  readonly language: string;
  readonly topic: string;
  readonly topic_slug: string;
  readonly source: {
    readonly title: string;
    readonly author: string;
    readonly publication: string;
    readonly url: string;
    readonly location: string;
    readonly date: string;
    readonly ref?: WordbankSourceRef;
  };
  readonly match: {
    readonly status: string;
    readonly type: string;
    readonly matched_text: string;
    readonly note: string;
  };
  readonly quote: string;
  readonly meaning: string;
  readonly explanation: string;
  readonly simple_rewrite: string;
  readonly tags: readonly string[];
  readonly origin?: WordbankOrigin;
  readonly conversation?: WordbankConversation;
}

type RawEntry = Record<string, unknown>;

const RECENT_LIMIT = 50;

export function utcStamp(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function slugifyTopic(topic: string): string {
  const raw = topic.trim().toLowerCase();
  const ascii = raw
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  if (ascii) return ascii.slice(0, 80);
  return `topic-${crypto.createHash('sha1').update(raw, 'utf8').digest('hex').slice(0, 10)}`;
}

export function normalizeExpression(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '');
}

export function sourceKey(ref: WordbankSourceRef): string {
  return ref.kind === 'library' ? `library:${ref.path}` : `conversation:${ref.sessionId}`;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function record(value: unknown): RawEntry {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RawEntry) : {};
}

export function refOf(entry: RawEntry): WordbankSourceRef | null {
  const ref = record(record(entry.source).ref);
  if (ref.kind === 'library' && typeof ref.path === 'string' && Number.isInteger(ref.n)) {
    return { kind: 'library', path: ref.path, n: ref.n as number };
  }
  if (
    ref.kind === 'conversation' &&
    typeof ref.sessionId === 'string' &&
    (ref.dir === 'in' || ref.dir === 'out') &&
    Number.isInteger(ref.seq)
  ) {
    return { kind: 'conversation', sessionId: ref.sessionId, dir: ref.dir, seq: ref.seq as number };
  }
  return null;
}

export function readEntries(root: string): RawEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, 'entries.jsonl'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: RawEntry[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (err) {
      throw new Error(`invalid JSONL at line ${index + 1}: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) out.push(value as RawEntry);
  });
  return out;
}

export interface ExistingMatch {
  readonly id: string;
  readonly expression: string;
  readonly createdAt: string;
  readonly sourceTitle: string;
  readonly sourceLocation: string;
  readonly sourceRef: WordbankSourceRef | null;
}

function matchOf(entry: RawEntry): ExistingMatch {
  const source = record(entry.source);
  return {
    id: str(entry.id),
    expression: str(entry.expression),
    createdAt: str(entry.created_at),
    sourceTitle: str(source.title),
    sourceLocation: str(source.location),
    sourceRef: refOf(entry),
  };
}

export function findExisting(entries: readonly RawEntry[], expression: string): ExistingMatch[] {
  const key = normalizeExpression(expression);
  if (!key) return [];
  return entries
    .filter(
      (entry) =>
        normalizeExpression(str(entry.expression)) === key ||
        (!!str(entry.requested_expression) && normalizeExpression(str(entry.requested_expression)) === key),
    )
    .map(matchOf);
}

export function findSameSource(
  entries: readonly RawEntry[],
  expression: string,
  ref: WordbankSourceRef,
): ExistingMatch | null {
  const key = sourceKey(ref);
  return (
    findExisting(entries, expression).find((match) => match.sourceRef && sourceKey(match.sourceRef) === key) ?? null
  );
}

function sortedJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v as RawEntry)
          .sort()
          .map((k) => [k, sort((v as RawEntry)[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function writeJson(file: string, value: unknown): void {
  writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

const byCreatedDesc = (a: RawEntry, b: RawEntry): number => {
  const x = str(a.created_at);
  const y = str(b.created_at);
  return x < y ? 1 : x > y ? -1 : 0;
};

function topicMarkdown(topic: string, entries: readonly RawEntry[]): string {
  const lines = [`# ${topic}`, ''];
  for (const entry of [...entries].sort(byCreatedDesc)) {
    const source = record(entry.source);
    const match = record(entry.match);
    const title = str(source.title) || 'unknown source';
    const location = str(source.location);
    const requested = str(entry.requested_expression).trim();
    const requestedLine = requested && requested !== entry.expression ? [`- Requested: ${requested}`] : [];
    const matchBits = [str(match.type).trim(), str(match.matched_text).trim()].filter(Boolean);
    const matchLine = match.type || match.matched_text ? [`- Match: ${matchBits.join(' · ')}`] : [];
    lines.push(
      `## ${str(entry.expression)}`,
      '',
      ...requestedLine,
      `- Language: ${entry.language === undefined ? 'unknown' : str(entry.language)}`,
      `- Created: ${str(entry.created_at)}`,
      `- Source: ${title}${location ? ` · ${location}` : ''}`,
      ...matchLine,
      `- Meaning: ${str(entry.meaning)}`,
      `- Simple rewrite: ${str(entry.simple_rewrite)}`,
      '',
      `> ${str(entry.quote).replace(/\n/g, '\n> ')}`,
      '',
      str(entry.explanation).trim(),
      '',
    );
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export function rebuildWordbank(root: string, now: Date): { totalEntries: number } {
  const entries = readEntries(root);
  const byTopic = new Map<string, RawEntry[]>();
  const languages = new Map<string, number>();
  const sources = new Map<string, number>();
  for (const entry of entries) {
    const slug = str(entry.topic_slug) || slugifyTopic(str(entry.topic) || 'uncategorized');
    byTopic.set(slug, [...(byTopic.get(slug) ?? []), entry]);
    const language = str(entry.language) || 'unknown';
    languages.set(language, (languages.get(language) ?? 0) + 1);
    const title = str(record(entry.source).title) || 'unknown source';
    sources.set(title, (sources.get(title) ?? 0) + 1);
  }

  const topicDir = path.join(root, 'by-topic');
  fs.rmSync(topicDir, { recursive: true, force: true });
  fs.mkdirSync(topicDir, { recursive: true });
  const topics: { slug: string; topic: string; count: number; languages: Record<string, number>; latest_at: string }[] =
    [];
  for (const slug of [...byTopic.keys()].sort()) {
    const topicEntries = byTopic.get(slug)!;
    const display = str(topicEntries[0]!.topic) || slug;
    const langs: Record<string, number> = {};
    for (const entry of topicEntries) {
      const language = str(entry.language) || 'unknown';
      langs[language] = (langs[language] ?? 0) + 1;
    }
    topics.push({
      slug,
      topic: display,
      count: topicEntries.length,
      languages: langs,
      latest_at: topicEntries.map((entry) => str(entry.created_at)).reduce((a, b) => (b > a ? b : a), ''),
    });
    fs.writeFileSync(path.join(topicDir, `${slug}.md`), topicMarkdown(display, topicEntries), 'utf8');
  }
  topics.sort((a, b) => b.count - a.count || (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0));

  const sourceList = [...sources.entries()]
    .map(([title, count]) => ({ title, count }))
    .sort((a, b) => b.count - a.count);
  const index = {
    updated_at: utcStamp(now),
    total_entries: entries.length,
    topics,
    languages: Object.fromEntries([...languages.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    sources: sourceList,
  };
  writeJson(path.join(root, 'index.json'), index);
  writeJson(path.join(root, 'recent.json'), [...entries].sort(byCreatedDesc).slice(0, RECENT_LIMIT));
  return { totalEntries: entries.length };
}

export interface CheckedEntry {
  readonly expression: string;
  readonly requestedExpression: string;
  readonly language: string;
  readonly topic: string;
  readonly meaning: string;
  readonly explanation: string;
  readonly simpleRewrite: string;
  readonly tags: readonly string[];
  readonly quote: string;
  readonly matchedText: string;
  readonly matchType: string;
  readonly source: {
    readonly title: string;
    readonly publication: string;
    readonly location: string;
    readonly ref: WordbankSourceRef;
  };
  readonly origin: WordbankOrigin;
  readonly conversation: WordbankConversation;
}

export function buildEntry(input: CheckedEntry, now: Date): WordbankEntry {
  const stamp = utcStamp(now);
  const topic = input.topic.trim() || 'uncategorized';
  return {
    id: crypto
      .createHash('sha1')
      .update(`${input.expression}\n${input.quote}\n${stamp}\n${sourceKey(input.source.ref)}`, 'utf8')
      .digest('hex')
      .slice(0, 16),
    created_at: stamp,
    expression: input.expression,
    requested_expression: input.requestedExpression || input.expression,
    language: input.language.trim().toLowerCase() || 'unknown',
    topic,
    topic_slug: slugifyTopic(topic),
    source: {
      title: input.source.title || 'unknown source',
      author: '',
      publication: input.source.publication,
      url: '',
      location: input.source.location,
      date: '',
      ref: input.source.ref,
    },
    match: { status: 'found', type: input.matchType, matched_text: input.matchedText, note: '' },
    quote: input.quote,
    meaning: input.meaning,
    explanation: input.explanation,
    simple_rewrite: input.simpleRewrite,
    tags: input.tags,
    origin: input.origin,
    conversation: input.conversation,
  };
}

export type AppendOutcome =
  | { readonly status: 'saved'; readonly entry: WordbankEntry }
  | { readonly status: 'existing'; readonly match: ExistingMatch };

export interface AppendResult {
  readonly outcomes: readonly AppendOutcome[];
  readonly totalEntries: number;
}

export function appendEntries(root: string, entries: readonly CheckedEntry[], now: Date): AppendResult {
  fs.mkdirSync(root, { recursive: true });
  const known: RawEntry[] = readEntries(root);
  const before = known.length;
  const saved: WordbankEntry[] = [];
  const outcomes: AppendOutcome[] = [];
  for (const input of entries) {
    const match = findSameSource(known, input.expression, input.source.ref);
    if (match) {
      outcomes.push({ status: 'existing', match });
      continue;
    }
    const entry = buildEntry(input, now);
    saved.push(entry);
    known.push(entry as unknown as RawEntry);
    outcomes.push({ status: 'saved', entry });
  }
  if (saved.length === 0) return { outcomes, totalEntries: before };
  const file = path.join(root, 'entries.jsonl');
  const lines = saved.map((entry) => `${sortedJson(entry)}\n`).join('');
  fs.appendFileSync(file, endsWithNewline(file) ? lines : `\n${lines}`, 'utf8');
  return { outcomes, totalEntries: rebuildWordbank(root, now).totalEntries };
}

function endsWithNewline(file: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw err;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return true;
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    fs.closeSync(fd);
  }
}

export function createWriteQueue(): <T>(work: () => T | Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => T | Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.catch(() => undefined);
    return run;
  };
}
