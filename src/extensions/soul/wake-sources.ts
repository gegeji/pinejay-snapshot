import type Database from 'better-sqlite3';

import type { SoulWakeSource, SoulWakeSourceEntry } from '../../shared/contracts/shared/agent-runs-wire.js';
import { readWakeBatch, type WakeEmail } from '../email/wake-batch.js';

export interface WakeCursors {
  mail?: number;
  nmem?: { index: Record<string, number>; polledAt: string };
  fragments?: number;
  issues?: string[];
  waiting?: string[];
  hermes?: number;
}

export interface WakeFinding {
  readonly entry: SoulWakeSourceEntry;
  readonly section: string;
  readonly immediate: boolean;
  advance(cursors: WakeCursors): void;
}

export interface WakeSource {
  readonly source: SoulWakeSource;
  started(cursors: WakeCursors): boolean;
  start(cursors: WakeCursors, now: Date): void | Promise<void>;
  find(cursors: WakeCursors, now: Date): WakeFinding | null | Promise<WakeFinding | null>;
}

const MAX_LISTED = 20;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

function entry(source: SoulWakeSource, count: number, origins: Record<string, number> = {}): SoulWakeSourceEntry {
  return { source, count, origins };
}

function countBy<T>(items: readonly T[], key: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return out;
}

export const MAIL_WAKE_MAX_LISTED = 40;
export const MAIL_WAKE_GATE_WAIT_MS = 10 * 60_000;
export const MAIL_WAKE_SETTLE_MS = 2 * 60_000;
const SAME_MATTER_LOOKBACK_DAYS = 30;

function emailLine(email: WakeEmail, stamp: (iso: string) => string): string {
  const sender = email.fromName ? `${JSON.stringify(email.fromName)} <${email.fromEmail}>` : email.fromEmail;
  const lines = [
    `- id ${email.id}, ${stamp(email.receivedAt)}, from ${sender}, subject ${JSON.stringify(email.subject)}, ` +
      `account ${JSON.stringify(email.accountLabel)}, screen ${email.screen}`,
  ];
  if (email.sameMatterAs.length > 0) {
    lines.push(`  same matter as id ${email.sameMatterAs.join(', ')} (same sender and deadline)`);
  }
  if (email.urgentPushed) lines.push('  already pushed to the user by the urgent-mail rule');
  return lines.join('\n');
}

export function mailSource(deps: {
  readonly feedDb: () => Database.Database;
  readonly maxEmailId: (db: Database.Database) => number;
  readonly stamp: (iso: string) => string;
}): WakeSource {
  return {
    source: 'mail',
    started: (cursors) => cursors.mail !== undefined,
    start(cursors) {
      cursors.mail = deps.maxEmailId(deps.feedDb());
    },
    find(cursors, now) {
      const afterId = cursors.mail!;
      const batch = readWakeBatch(deps.feedDb(), {
        afterId,
        limit: MAIL_WAKE_MAX_LISTED,
        matterSinceIso: new Date(now.getTime() - SAME_MATTER_LOOKBACK_DAYS * 86_400_000).toISOString(),
      });
      if (batch.lastId === null) return null;
      const lastId = batch.lastId;
      if (batch.emails.length === 0) {
        cursors.mail = lastId;
        return null;
      }
      const age = batch.newestFetchedAt ? now.getTime() - Date.parse(batch.newestFetchedAt) : Infinity;
      if (age < MAIL_WAKE_SETTLE_MS || (!batch.allScreened && age < MAIL_WAKE_GATE_WAIT_MS)) return null;
      const total = batch.emails.length + batch.unlisted;
      const lines = [
        `### New mail: ${total} ${total === 1 ? 'email' : 'emails'}`,
        'Read the normal emails that might matter in full before you judge them (read_email).',
        batch.emails.map((email) => emailLine(email, deps.stamp)).join('\n'),
      ];
      if (batch.unlisted > 0) {
        lines.push(
          `${batch.unlisted} more ${batch.unlisted === 1 ? 'email is' : 'emails are'} not listed; find them with search_email.`,
        );
      }
      return {
        entry: entry(
          'mail',
          total,
          countBy(batch.emails, (email) => email.accountLabel),
        ),
        section: lines.join('\n'),
        immediate: true,
        advance: (c) => {
          c.mail = lastId;
        },
      };
    },
  };
}

export interface ListedThread {
  readonly id: string;
  readonly title: string;
  readonly messages: number;
  readonly source: string;
}

export const NMEM_POLL_MS = 30 * 60_000;
const NMEM_INDEX_MAX = 300;
export const NMEM_WAKE_SOURCES: ReadonlySet<string> = new Set(['codex', 'claude-code', 'nanoclaw']);
const NMEM_SOURCE_NAMES: Record<string, string> = { codex: 'Codex', 'claude-code': 'Claude Code', nanoclaw: 'Pinejay' };

export function nmemThreadSource(deps: {
  readonly listThreads: () => Promise<ListedThread[]>;
  readonly isOwnThread: (threadId: string) => boolean;
}): WakeSource {
  function indexOf(threads: readonly ListedThread[]): Record<string, number> {
    const index: Record<string, number> = {};
    for (const thread of threads.slice(0, NMEM_INDEX_MAX)) index[thread.id] = thread.messages;
    return index;
  }
  return {
    source: 'nmem-threads',
    started: (cursors) => cursors.nmem !== undefined,
    async start(cursors, now) {
      cursors.nmem = { index: indexOf(await deps.listThreads()), polledAt: now.toISOString() };
    },
    async find(cursors, now) {
      const previous = cursors.nmem!;
      if (now.getTime() - Date.parse(previous.polledAt) < NMEM_POLL_MS) return null;
      const threads = await deps.listThreads();
      const changed = threads.filter(
        (thread) =>
          NMEM_WAKE_SOURCES.has(thread.source) &&
          !deps.isOwnThread(thread.id) &&
          thread.messages > (previous.index[thread.id] ?? 0),
      );
      const next = { index: indexOf(threads), polledAt: now.toISOString() };
      if (changed.length === 0) {
        cursors.nmem = next;
        return null;
      }
      const listed = changed.slice(0, MAX_LISTED).map((thread) => {
        const before = previous.index[thread.id];
        const what =
          before === undefined ? `new, ${thread.messages} messages` : `${thread.messages - before} new messages`;
        return `- ${thread.id}, ${NMEM_SOURCE_NAMES[thread.source] ?? thread.source}, ${what}, title ${JSON.stringify(clip(thread.title, 100))}`;
      });
      if (changed.length > MAX_LISTED) listed.push(`${changed.length - MAX_LISTED} more are not listed.`);
      return {
        entry: entry(
          'nmem-threads',
          changed.length,
          countBy(changed, (thread) => NMEM_SOURCE_NAMES[thread.source] ?? thread.source),
        ),
        section: [
          `### Conversations synced to nmem: ${changed.length}`,
          'The user worked in these conversations, in other clients or with other agents. Read the ones that may ' +
            'matter with thread_search and mem_fs before you judge them.',
          listed.join('\n'),
        ].join('\n'),
        immediate: false,
        advance: (c) => {
          c.nmem = next;
        },
      };
    },
  };
}

export interface NewFragment {
  readonly id: number;
  readonly date: string | null;
  readonly origin: string;
  readonly excerpt: string;
}

export function chronicleFragmentSource(deps: {
  readonly maxFragmentId: () => number | null;
  readonly fragmentsAfter: (afterId: number, limit: number) => { fragments: NewFragment[]; total: number } | null;
}): WakeSource {
  return {
    source: 'chronicle-fragments',
    started: (cursors) => cursors.fragments !== undefined,
    start(cursors) {
      const max = deps.maxFragmentId();
      if (max !== null) cursors.fragments = max;
    },
    find(cursors) {
      const read = deps.fragmentsAfter(cursors.fragments!, MAX_LISTED);
      if (!read || read.total === 0) return null;
      const lastId = Math.max(...read.fragments.map((fragment) => fragment.id));
      const total = read.total;
      const lines = read.fragments.map(
        (fragment) =>
          `- id ${fragment.id}, ${fragment.date ?? 'undated'}, ${fragment.origin}: ${JSON.stringify(clip(fragment.excerpt, 160))}`,
      );
      if (total > read.fragments.length) lines.push(`${total - read.fragments.length} more wait for the next check.`);
      return {
        entry: entry(
          'chronicle-fragments',
          read.fragments.length,
          countBy(read.fragments, (fragment) => fragment.origin),
        ),
        section: [
          `### New Chronicle fragments: ${read.fragments.length}`,
          'What the user wrote or said that the Chronicle stored. Look up related people and events with chronicle_query when it matters.',
          lines.join('\n'),
        ].join('\n'),
        immediate: false,
        advance: (c) => {
          c.fragments = lastId;
        },
      };
    },
  };
}

export interface FiringIssue {
  readonly issueKey: string;
  readonly title: string;
  readonly firstSeenAt: string;
  readonly occurrenceCount: number;
  readonly nextStep: string | null;
}

export const LASTING_ISSUE_MS = 30 * 60_000;

export function lastingIssueSource(deps: {
  readonly firing: () => FiringIssue[];
  readonly stamp: (iso: string) => string;
}): WakeSource {
  return {
    source: 'lasting-issue',
    started: (cursors) => cursors.issues !== undefined,
    start(cursors) {
      cursors.issues = deps.firing().map((issue) => issue.issueKey);
    },
    find(cursors, now) {
      const firing = deps.firing();
      const firingKeys = new Set(firing.map((issue) => issue.issueKey));
      cursors.issues = cursors.issues!.filter((key) => firingKeys.has(key));
      const handed = new Set(cursors.issues);
      const lasting = firing
        .filter(
          (issue) => !handed.has(issue.issueKey) && now.getTime() - Date.parse(issue.firstSeenAt) >= LASTING_ISSUE_MS,
        )
        .slice(0, MAX_LISTED);
      if (lasting.length === 0) return null;
      const lines = lasting.map((issue) => {
        const next = issue.nextStep ? `, next step: ${clip(issue.nextStep, 200)}` : '';
        return `- ${issue.title} (since ${deps.stamp(issue.firstSeenAt)}, ${issue.occurrenceCount} times${next})`;
      });
      return {
        entry: entry('lasting-issue', lasting.length),
        section: [
          `### Problems still firing after ${LASTING_ISSUE_MS / 60_000} minutes: ${lasting.length}`,
          'Tell the user only when it affects something they rely on and they likely do not know yet.',
          lines.join('\n'),
        ].join('\n'),
        immediate: false,
        advance: (c) => {
          c.issues = [...new Set([...(c.issues ?? []), ...lasting.map((issue) => issue.issueKey)])];
        },
      };
    },
  };
}

export interface WaitingItem {
  readonly id: string;
  readonly kind: 'approval' | 'check';
  readonly text: string;
  readonly since: string;
}

export function waitingSource(deps: {
  readonly waiting: () => WaitingItem[];
  readonly stamp: (iso: string) => string;
}): WakeSource {
  const key = (item: WaitingItem) => `${item.kind}:${item.id}`;
  return {
    source: 'waiting-for-user',
    started: (cursors) => cursors.waiting !== undefined,
    start(cursors) {
      cursors.waiting = deps.waiting().map(key);
    },
    find(cursors) {
      const waiting = deps.waiting();
      const keys = new Set(waiting.map(key));
      cursors.waiting = cursors.waiting!.filter((k) => keys.has(k));
      const handed = new Set(cursors.waiting);
      const fresh = waiting.filter((item) => !handed.has(key(item))).slice(0, MAX_LISTED);
      if (fresh.length === 0) return null;
      const line = (item: WaitingItem) =>
        `- ${item.kind === 'approval' ? 'approval' : 'check request'} ${item.id}, since ${deps.stamp(item.since)}${handed.has(key(item)) ? '' : ', new'}: ${JSON.stringify(clip(item.text, 160))}`;
      const lines = fresh.map(line);
      if (lines.length < MAX_LISTED) {
        const previous = waiting.filter((item) => handed.has(key(item)));
        lines.push(...previous.slice(0, MAX_LISTED - lines.length).map(line));
      }
      if (waiting.length > MAX_LISTED) lines.push(`${waiting.length - MAX_LISTED} more are not listed.`);
      const origins = countBy(fresh, (item) => (item.kind === 'approval' ? 'approvals' : 'checks'));
      return {
        entry: entry('waiting-for-user', fresh.length, origins),
        section: [
          `### Waiting for the user: ${fresh.length} new, ${waiting.length} in all`,
          'Approvals wait in the panel and on Telegram admin; check requests are asked in the Chronicle group. ' +
            'Mention them only when one is urgent or they pile up; one message for all of them.',
          lines.join('\n'),
        ].join('\n'),
        immediate: false,
        advance: (c) => {
          c.waiting = [...new Set([...(c.waiting ?? []), ...fresh.map(key)])];
        },
      };
    },
  };
}

export interface HandedReview {
  readonly eventId: number;
  readonly itemId: string;
  readonly text: string;
}

export function hermesReviewSource(deps: {
  readonly maxEventId: () => number;
  readonly handedAfter: (afterId: number) => HandedReview[];
}): WakeSource {
  return {
    source: 'hermes-review',
    started: (cursors) => cursors.hermes !== undefined,
    start(cursors) {
      cursors.hermes = deps.maxEventId();
    },
    find(cursors) {
      const items = deps.handedAfter(cursors.hermes!);
      if (items.length === 0) return null;
      const lastId = Math.max(...items.map((item) => item.eventId));
      return {
        entry: entry('hermes-review', items.length),
        section: [
          `### Hermes review: ${items.length} ${items.length === 1 ? 'item' : 'items'}`,
          'Hermes looked back over the user’s recent conversations and wrote these for the user. They are not sent; ' +
            'tell the user only what is new to them and worth acting on, in your own words.',
          items.map((item) => `- review ${item.itemId}:\n${clip(item.text, 1200)}`).join('\n'),
        ].join('\n'),
        immediate: false,
        advance: (c) => {
          c.hermes = lastId;
        },
      };
    },
  };
}
