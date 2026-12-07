import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { nmemApiUrl, nmemBin, nmemCliEnv } from '../nmem/nmem-cli.js';

const execFileAsync = promisify(execFile);

export const SESSION_DIGEST_FILE = 'session-digest.json';
export const THREAD_INDEX_FILE = 'thread-index.json';
export const SESSION_DIGEST_DAYS = 7;
export const SESSION_DIGEST_MAX_AGE_HOURS = 26;

const SOURCES = new Set(['claude-code', 'codex', 'nanoclaw']);
const LIST_PAGE = 100;
const MAX_LISTED = 50_000;
const SHOW_PAGE = 500;
const PROBE_CONCURRENCY = 6;
const USER_HEAD = 8;
const USER_TAIL = 16;
const SIGNAL_CAP = 12;
const USER_CHARS = 280;
const SIGNAL_CHARS = 400;
const LAST_CHARS = 300;
const TOTAL_CHARS = 150_000;

export type FrictionSignal = 'blocked' | 'handback' | 'correction' | 'repeat_failure';

const ASSISTANT_SIGNALS: ReadonlyArray<[FrictionSignal, RegExp]> = [
  [
    'blocked',
    /(权限|审批|分类器|classifier|auto[ -]?mode|自动模式).{0,16}(拦|拒绝|阻止|denied|blocked)|被拦(下|住|截)|permission denied|denied by/i,
  ],
  ['handback', /(需要|请|得)你(来)?(手动)?(执行|运行|操作|合并|点击|登录)|你来(执行|运行|合并)|you('ll)? need to run/i],
  ['repeat_failure', /(再次|仍然|仍旧|还是|又)(失败|报错|出错|超时)|still fail/i],
];
const USER_CORRECTION = /^(不对|不是|错了|我说过|我刚才说|我不是说|为什么(还|又)|你(又|还)是|又来)/;
const NOT_TYPED =
  /^(This session is being continued|<command-|<system-reminder|<local-command|Caveat:|\[Request interrupted)/;

export interface DigestMessage {
  index: number;
  role: 'user' | 'assistant';
  at: string;
  signals: FrictionSignal[];
  text: string;
}

export interface DigestThread {
  id: string;
  title: string;
  source: string;
  firstAt: string;
  lastAt: string;
  messageCount: number;
  messages: DigestMessage[];
  lastReply: string | null;
}

export interface SessionDigest {
  generatedAt: string;
  windowStart: string;
  threads: DigestThread[];
  omittedThreads: number;
  errors: string[];
}

export type NmemCli = (args: string[]) => Promise<string>;

interface ListedThread {
  id: string;
  source?: string;
  title?: string;
  messages?: number;
}

export type ThreadIndex = Record<string, { messages: number; lastAt: string | null }>;

interface ShownThread {
  id?: string;
  title?: string;
  source?: string;
  total_messages?: number;
  messages?: ShownMessage[];
}

interface ShownMessage {
  index: number;
  role: string;
  content: string | null;
  timestamp: string;
}

export function defaultNmemCli(settings: Pick<HostExtensionSettings, 'processEnv'>): NmemCli {
  return async (args) => {
    const { stdout } = await execFileAsync(nmemBin(), ['--api-url', nmemApiUrl(), '--json', ...args], {
      env: { ...settings.processEnv(), ...nmemCliEnv() },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    });
    return stdout;
  };
}

export async function collectSessionDigest(input: {
  now: Date;
  cli: NmemCli;
  index?: ThreadIndex;
}): Promise<{ digest: SessionDigest; index: ThreadIndex }> {
  const windowStart = new Date(input.now.getTime() - SESSION_DIGEST_DAYS * 24 * 3600 * 1000).toISOString();
  const errors: string[] = [];
  const previous = input.index ?? {};
  const index: ThreadIndex = {};

  const listed: ListedThread[] = [];
  for (let offset = 0; offset < MAX_LISTED; offset += LIST_PAGE) {
    const page = JSON.parse(
      await input.cli(['t', 'list', '--limit', String(LIST_PAGE), '--offset', String(offset)]),
    ) as { threads?: ListedThread[] };
    const threads = page.threads ?? [];
    listed.push(...threads.filter((t) => t.source && SOURCES.has(t.source)));
    if (threads.length < LIST_PAGE) break;
  }

  const active: Array<{ id: string; count: number }> = [];
  await pool(listed, PROBE_CONCURRENCY, async (entry) => {
    const count = typeof entry.messages === 'number' ? entry.messages : -1;
    const known = previous[entry.id];
    let lastAt: string | null;
    if (known && known.messages === count) {
      lastAt = known.lastAt;
    } else if (count === 0) {
      lastAt = null;
    } else {
      try {
        const tail = await show(input.cli, entry.id, 1, Math.max(0, count - 1));
        const last = tail.messages?.at(-1);
        lastAt = last ? toIso(last.timestamp) : null;
      } catch (err) {
        errors.push(`${entry.id}: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
    index[entry.id] = { messages: count, lastAt };
    if (lastAt && lastAt >= windowStart) active.push({ id: entry.id, count });
  });

  const threads: DigestThread[] = [];
  await pool(active, PROBE_CONCURRENCY, async ({ id, count }) => {
    try {
      const thread = digestThread(await readWindow(input.cli, id, count, windowStart), windowStart);
      if (thread) threads.push(thread);
    } catch (err) {
      errors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  threads.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
  const kept: DigestThread[] = [];
  let used = 0;
  for (const thread of threads) {
    const size = threadChars(thread);
    if (used + size > TOTAL_CHARS) continue;
    kept.push(thread);
    used += size;
  }
  return {
    digest: {
      generatedAt: input.now.toISOString(),
      windowStart,
      threads: kept,
      omittedThreads: threads.length - kept.length,
      errors,
    },
    index,
  };
}

async function show(cli: NmemCli, id: string, limit: number, offset: number): Promise<ShownThread> {
  return JSON.parse(await cli(['t', 'show', id, '--limit', String(limit), '--offset', String(offset)])) as ShownThread;
}

async function readWindow(cli: NmemCli, id: string, count: number, windowStart: string): Promise<ShownThread> {
  let head: ShownThread | null = null;
  const messages: ShownMessage[] = [];
  let end = count;
  while (end > 0) {
    const offset = Math.max(0, end - SHOW_PAGE);
    const page = await show(cli, id, end - offset, offset);
    head ??= page;
    const chunk = page.messages ?? [];
    messages.unshift(...chunk);
    if (chunk.length === 0 || toIso(chunk[0].timestamp) < windowStart) break;
    end = offset;
  }
  return { ...(head ?? {}), id, messages };
}

async function pool<T>(items: readonly T[], size: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await run(items[next++]);
  });
  await Promise.all(workers);
}

function digestThread(shown: ShownThread, windowStart: string): DigestThread | null {
  if (!shown.id || !Array.isArray(shown.messages)) return null;
  const inWindow = shown.messages.filter((m) => typeof m.timestamp === 'string' && toIso(m.timestamp) >= windowStart);
  if (inWindow.length === 0) return null;

  const user: DigestMessage[] = [];
  const signals: DigestMessage[] = [];
  let lastReply: string | null = null;
  for (const message of inWindow) {
    const content = (message.content ?? '').trim();
    if (!content) continue;
    const at = toIso(message.timestamp);
    if (message.role === 'user') {
      if (NOT_TYPED.test(content)) continue;
      const found: FrictionSignal[] = USER_CORRECTION.test(content) ? ['correction'] : [];
      user.push({ index: message.index, role: 'user', at, signals: found, text: clip(content, USER_CHARS) });
    } else if (message.role === 'assistant') {
      const found = ASSISTANT_SIGNALS.filter(([, re]) => re.test(content)).map(([name]) => name);
      if (found.length > 0) {
        signals.push({
          index: message.index,
          role: 'assistant',
          at,
          signals: found,
          text: clip(content, SIGNAL_CHARS),
        });
      }
      if (!content.startsWith('[Used tool:')) lastReply = clip(content, LAST_CHARS);
    }
  }

  const keptUser =
    user.length > USER_HEAD + USER_TAIL ? [...user.slice(0, USER_HEAD), ...user.slice(-USER_TAIL)] : user;
  const corrections = user.filter((m) => m.signals.length > 0 && !keptUser.includes(m));
  const messages = [...keptUser, ...corrections, ...signals.slice(-SIGNAL_CAP)].sort((a, b) => a.index - b.index);

  return {
    id: shown.id,
    title: shown.title ?? '',
    source: shown.source ?? '',
    firstAt: toIso(inWindow[0].timestamp),
    lastAt: toIso(inWindow[inWindow.length - 1].timestamp),
    messageCount: inWindow.length,
    messages,
    lastReply,
  };
}

function threadChars(thread: DigestThread): number {
  return thread.messages.reduce((sum, m) => sum + m.text.length, thread.title.length + (thread.lastReply?.length ?? 0));
}

function toIso(timestamp: string): string {
  const parsed = new Date(timestamp);
  return Number.isNaN(parsed.getTime()) ? timestamp : parsed.toISOString();
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ');
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

export function writeSessionDigest(dir: string, digest: SessionDigest): void {
  writeJsonAtomic(path.join(dir, SESSION_DIGEST_FILE), digest);
}

export function readThreadIndex(dir: string): ThreadIndex {
  const file = path.join(dir, THREAD_INDEX_FILE);
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as ThreadIndex;
  } catch {
    return {};
  }
}

export function writeThreadIndex(dir: string, index: ThreadIndex): void {
  writeJsonAtomic(path.join(dir, THREAD_INDEX_FILE), index);
}

export function readRunSessionDigest(dir: string, runId: string): SessionDigest | { missing: string } {
  const file = path.join(dir, 'runs', `${runId}.json`);
  if (!fs.existsSync(file)) return { missing: `no session digest was frozen for run ${runId}` };
  return JSON.parse(fs.readFileSync(file, 'utf8')) as SessionDigest;
}

function writeJsonAtomic(target: string, value: unknown): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value));
  fs.renameSync(temp, target);
}

export function readSessionDigest(dir: string, now: Date): SessionDigest | { missing: string } {
  const file = path.join(dir, SESSION_DIGEST_FILE);
  if (!fs.existsSync(file)) return { missing: 'session digest not collected yet' };
  const digest = JSON.parse(fs.readFileSync(file, 'utf8')) as SessionDigest;
  const ageHours = (now.getTime() - new Date(digest.generatedAt).getTime()) / 3600_000;
  if (!(ageHours <= SESSION_DIGEST_MAX_AGE_HOURS)) {
    return { missing: `session digest is ${Math.round(ageHours)}h old (generated ${digest.generatedAt})` };
  }
  return digest;
}

export function renderSessionIndex(digest: SessionDigest | { missing: string }): string {
  if ('missing' in digest) return `- Omission: ${digest.missing}`;
  const lines: string[] = [
    `Window from ${digest.windowStart}. ${digest.threads.length} threads` +
      (digest.omittedThreads > 0 ? `, ${digest.omittedThreads} older threads left out by the size budget` : '') +
      (digest.errors.length > 0 ? `, ${digest.errors.length} threads unreadable` : '') +
      '.',
    'Each line is one thread: `thread_id` (source) title, dates, messages in the window and friction signals. Read its messages with review_thread_messages.',
    '',
  ];
  for (const thread of digest.threads) {
    const signals = new Map<FrictionSignal, number>();
    for (const m of thread.messages)
      for (const signal of m.signals) signals.set(signal, (signals.get(signal) ?? 0) + 1);
    const signalText = signals.size > 0 ? `, signals ${[...signals].map(([name, n]) => `${name}×${n}`).join(' ')}` : '';
    const indexes =
      thread.messages.length > 0
        ? `, shown #${thread.messages[0].index}–#${thread.messages[thread.messages.length - 1].index}`
        : '';
    lines.push(
      `- \`${thread.id}\` (${thread.source}) ${thread.title || '(untitled)'} — ${thread.firstAt.slice(0, 10)} to ${thread.lastAt.slice(0, 10)}, ${thread.messageCount} messages in window${indexes}${signalText}`,
    );
  }
  return lines.join('\n');
}

export function renderThreadMessage(threadId: string, m: DigestMessage): string {
  const tag = m.signals.length > 0 ? ` {${m.signals.join(',')}}` : '';
  return `- [${threadId}#${m.index}] ${m.at.slice(0, 10)} ${m.role}${tag}: ${m.text}`;
}

export function digestMessageText(digest: SessionDigest, threadId: string, index: number): string | null {
  const thread = digest.threads.find((t) => t.id === threadId);
  return thread?.messages.find((m) => m.index === index)?.text ?? null;
}
