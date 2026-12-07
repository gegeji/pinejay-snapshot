import type Database from 'better-sqlite3';

import type { WikiCitationDetail } from '../../shared/contracts/shared/wiki-wire.js';
import {
  locateSession,
  readConversation,
  type ConversationScope,
  sessionStillStored,
  topicName,
  type ConversationRef,
  type ConversationTurn,
} from './conversations.js';
import { contentDigest } from './library-split.js';
import type { Library } from './library.js';
import {
  citationRow,
  citationSummary,
  insertCitation,
  pageDisplayNumbers,
  WikiInputError,
  type WriteBasis,
} from './store.js';

const MAX_TURNS = 12;

function optionalLabel(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.trim().length > 80) {
    throw new WikiInputError('invalid', `${field} is a short text of up to 80 characters`);
  }
  return value.trim();
}

export interface PreparedCitation {
  readonly kind: 'library' | 'conversation';
  readonly title: string;
  readonly locator: Record<string, unknown>;
  readonly quoted: string;
}

export function citeLibrary(
  db: Database.Database,
  library: Library,
  input: { pageId: unknown; path: unknown; n: unknown; bookTitle?: unknown; basis: WriteBasis; createdBy: string },
  now: Date,
) {
  return insertCitation(
    db,
    {
      ...prepareLibraryCitation(library, input),
      pageId: input.pageId as string,
      createdBy: input.createdBy,
      basis: input.basis,
    },
    now,
  );
}

export function prepareLibraryCitation(
  library: Library,
  input: { path: unknown; n: unknown; bookTitle?: unknown },
): PreparedCitation {
  if (typeof input.path !== 'string' || typeof input.n !== 'number' || !Number.isInteger(input.n) || input.n < 0) {
    throw new WikiInputError('invalid', 'A library citation needs path and a paragraph number n');
  }
  const listed = library.docByPath(input.path);
  const doc = listed ? library.read(listed.docId) : null;
  if (!doc) throw new WikiInputError('source-not-found', `No library file ${input.path}`);
  const paragraph = doc.paragraphs[input.n];
  if (paragraph === undefined) {
    throw new WikiInputError(
      'source-not-found',
      `${input.path} has ${doc.paragraphs.length} paragraphs, no ${input.n}`,
    );
  }
  library.ensureBookIndexed(doc.book);
  const bookTitle = optionalLabel(input.bookTitle, 'bookTitle') ?? doc.book;
  const docTitle = doc.citationTitle ?? bookTitle;
  return {
    kind: 'library',
    title: docTitle === bookTitle ? docTitle : `${docTitle}，${bookTitle}`,
    locator: {
      path: doc.path,
      n: input.n,
      fileDigest: doc.digest,
      paragraphDigest: contentDigest(paragraph),
      book: doc.book,
      bookTitle,
      docTitle,
    },
    quoted: paragraph,
  };
}

export function citeConversation(
  db: Database.Database,
  input: {
    pageId: unknown;
    sessionId: unknown;
    turns: unknown;
    label?: unknown;
    basis: WriteBasis;
    createdBy: string;
    scope: ConversationScope;
    requiredEpoch?: number;
  },
  now: Date,
) {
  return insertCitation(
    db,
    {
      ...prepareConversationCitation(input),
      pageId: input.pageId as string,
      createdBy: input.createdBy,
      basis: input.basis,
    },
    now,
  );
}

export function prepareConversationCitation(input: {
  sessionId: unknown;
  turns: unknown;
  label?: unknown;
  scope: ConversationScope;
  requiredEpoch?: number;
}): PreparedCitation {
  if (typeof input.sessionId !== 'string') throw new WikiInputError('invalid', 'sessionId is required');
  if (!Array.isArray(input.turns) || input.turns.length === 0 || input.turns.length > MAX_TURNS) {
    throw new WikiInputError('invalid', `turns is a list of 1 to ${MAX_TURNS} { dir, seq } references`);
  }
  const location = locateSession(input.sessionId, input.scope);
  const conversation = location ? readConversation(location) : null;
  if (!location || !conversation) throw new WikiInputError('source-not-found', `No conversation ${input.sessionId}`);
  const refs = input.turns as ConversationRef[];
  const picked: ConversationTurn[] = [];
  for (const ref of refs) {
    const turn = conversation.find((candidate) => candidate.dir === ref?.dir && candidate.seq === ref?.seq);
    if (!turn) {
      throw new WikiInputError(
        'source-not-found',
        `No turn ${String(ref?.dir)} ${String(ref?.seq)} in ${input.sessionId}`,
      );
    }
    if (input.requiredEpoch !== undefined && turn.epoch !== input.requiredEpoch) {
      throw new WikiInputError('basis-rejected', 'Every cited turn must belong to the discussion being supplemented');
    }
    if (!picked.includes(turn)) picked.push(turn);
  }
  picked.sort((a, b) => conversation.indexOf(a) - conversation.indexOf(b));
  const firstIndex = conversation.indexOf(picked[0]!);
  const anchor =
    picked.find((turn) => turn.dir === 'in') ??
    conversation
      .slice(0, firstIndex)
      .reverse()
      .find((turn) => turn.dir === 'in' && (input.requiredEpoch === undefined || turn.epoch === input.requiredEpoch)) ??
    null;
  const topic = topicName(location.agentGroupId);
  const label = optionalLabel(input.label, 'label');
  return {
    kind: 'conversation',
    title: label ?? topic,
    locator: {
      agentGroupId: location.agentGroupId,
      sessionId: location.sessionId,
      epoch: picked[0]!.epoch,
      refs: picked.map((turn) => ({ dir: turn.dir, seq: turn.seq })),
      anchorMessageId: anchor?.messageId ?? null,
      topic,
      at: picked[0]!.timestamp,
    },
    quoted: JSON.stringify(picked.map((turn) => ({ role: turn.role, text: turn.text, timestamp: turn.timestamp }))),
  };
}

export function citeUnsourced(
  db: Database.Database,
  input: { pageId: unknown; note: unknown; basis: WriteBasis; createdBy: string },
  now: Date,
) {
  if (typeof input.note !== 'string' || !input.note.trim() || input.note.trim().length > 120) {
    throw new WikiInputError('invalid', 'An unsourced citation needs a short note of up to 120 characters');
  }
  const note = input.note.trim();
  return insertCitation(
    db,
    {
      pageId: input.pageId as string,
      kind: 'unsourced',
      title: note,
      locator: {},
      quoted: note,
      createdBy: input.createdBy,
      basis: input.basis,
    },
    now,
  );
}

export function citationDetail(db: Database.Database, library: Library, citationId: string): WikiCitationDetail | null {
  const row = citationRow(db, citationId);
  if (!row) return null;
  const citation = citationSummary(row, pageDisplayNumbers(db, row.page_id).get(row.id));
  const locator = JSON.parse(row.locator) as Record<string, unknown>;
  switch (row.kind) {
    case 'library': {
      const resolved = library.resolve({
        path: String(locator.path),
        n: Number(locator.n),
        fileDigest: String(locator.fileDigest),
        paragraphDigest: String(locator.paragraphDigest),
      });
      const doc = resolved.doc;
      return {
        kind: 'library',
        citation: resolved.status === 'valid' ? citation : { ...citation, status: 'missing' },
        docId: doc?.docId ?? null,
        book: String(locator.bookTitle ?? locator.book ?? ''),
        docTitle: String(locator.docTitle ?? locator.path),
        n: resolved.status === 'valid' ? resolved.n : null,
        total: doc?.paragraphs.length ?? 0,
        text: row.quoted,
      };
    }
    case 'conversation': {
      const location = { agentGroupId: String(locator.agentGroupId), sessionId: String(locator.sessionId) };
      const anchor = typeof locator.anchorMessageId === 'string' ? locator.anchorMessageId : null;
      return {
        kind: 'conversation',
        citation,
        topic: String(locator.topic ?? ''),
        at: String(locator.at ?? row.created_at),
        turns: JSON.parse(row.quoted) as { role: 'user' | 'assistant'; text: string; timestamp: string }[],
        fullConversation:
          anchor && sessionStillStored(location) ? { sessionId: location.sessionId, messageId: anchor } : null,
      };
    }
    case 'web':
      return {
        kind: 'web',
        citation,
        url: String(locator.url ?? ''),
        pageTitle: String(locator.pageTitle ?? row.title),
        fetchedAt: String(locator.fetchedAt ?? row.created_at),
        text: row.quoted,
      };
    case 'unsourced':
      return { kind: 'unsourced', citation, note: row.quoted };
    case 'external':
      return {
        kind: 'external',
        citation,
        channel: String(locator.channel ?? 'Lody'),
        sessionTitle: String(locator.sessionTitle ?? row.title),
        at: String(locator.at ?? row.created_at),
        turns: JSON.parse(row.quoted) as {
          role: 'user' | 'assistant';
          author: string;
          text: string;
          timestamp: string;
        }[],
        snapshotId: String(locator.snapshotId ?? ''),
        link: String(locator.link ?? ''),
      };
  }
}
