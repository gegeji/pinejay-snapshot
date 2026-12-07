import type Database from 'better-sqlite3';
import type http from 'node:http';
import { z } from 'zod';

import type { BoardRouteContext } from '../../shared/contracts/host-service.js';
import type {
  WikiChangesResponse,
  WikiCitationSummary,
  WikiConversationHitView,
  WikiLibraryHitView,
  WikiWebFetchResult,
} from '../../shared/contracts/shared/wiki-wire.js';
import { endJson, ID, readJsonBody, writerOf } from './board-http.js';
import { prepareConversationCitation, prepareLibraryCitation } from './citations.js';
import { WIKI_ERROR_STATUS } from './container-service.js';
import { searchConversations } from './conversations.js';
import { listChanges, panelWrite, replayPanelResult, requireRequestId, revertChange, saveBlock } from './edits.js';
import type { Library } from './library.js';
import { citationRow, citationSummary, insertCitation, pageDisplayNumbers, WikiInputError } from './store.js';
import { citeWeb, fetchWebSnapshot, type WebFetcher } from './web-fetch.js';

interface EditDeps {
  readonly db: Database.Database;
  readonly library: () => Library;
  readonly now: Date;
  readonly fetchWeb?: WebFetcher;
}

const EVERY_TOPIC = () => true;

function searchLibrary(library: Library, query: string): WikiLibraryHitView[] {
  if (!query) return [];
  let hits = library.search(query, { limit: 20 });
  const books = [...new Set(hits.filter((hit) => hit.n === null).map((hit) => hit.book))].slice(0, 2);
  for (const book of books) {
    library.ensureBookIndexed(book);
    hits = [...hits, ...library.search(query, { book, limit: 20 })];
  }
  const seen = new Set<string>();
  const paragraphs: WikiLibraryHitView[] = [];
  for (const hit of hits) {
    if (hit.n === null || hit.text === null) continue;
    const key = `${hit.docId}:${hit.n}`;
    if (seen.has(key)) continue;
    seen.add(key);
    paragraphs.push({ docId: hit.docId, book: hit.book, title: hit.title, n: hit.n, text: hit.text.slice(0, 600) });
  }
  return paragraphs.slice(0, 20);
}

function searchTurns(query: string): WikiConversationHitView[] {
  if (!query) return [];
  return searchConversations(query, EVERY_TOPIC, 20).map((hit) => ({
    sessionId: hit.sessionId,
    topic: hit.topic,
    dir: hit.turn.dir,
    seq: hit.turn.seq,
    role: hit.turn.role,
    timestamp: hit.turn.timestamp,
    text: hit.turn.text.slice(0, 400),
  }));
}

const citationResult = z.looseObject({
  citation: z.looseObject({
    id: z.string(),
    number: z.number(),
    kind: z.enum(['library', 'conversation', 'web', 'unsourced', 'external']),
    title: z.string(),
    status: z.enum(['valid', 'changed', 'missing']),
    at: z.string().nullable(),
  }),
}) satisfies z.ZodType<{ citation: WikiCitationSummary }>;

const fetchWebResult: z.ZodType<WikiWebFetchResult> = z.looseObject({
  snapshotId: z.string(),
  url: z.string(),
  finalUrl: z.string(),
  title: z.string(),
  fetchedAt: z.string(),
  truncated: z.boolean(),
  paragraphs: z.array(z.looseObject({ n: z.number(), text: z.string() })),
});

function addCitation(
  db: Database.Database,
  library: Library,
  pageId: string,
  body: Record<string, unknown>,
  actor: string,
  now: Date,
) {
  return panelWrite(
    db,
    { requestId: body.requestId, action: 'cite', actor, target: pageId },
    now,
    () => {
      const basis = { messageId: body.requestId as string };
      let added: { citationId: string };
      if (body.kind === 'library') {
        const doc = typeof body.docId === 'string' ? library.docById(body.docId) : null;
        if (!doc) throw new WikiInputError('source-not-found', 'No such library file');
        const prepared = prepareLibraryCitation(library, { path: doc.path, n: body.n });
        added = insertCitation(db, { ...prepared, pageId, createdBy: actor, basis }, now);
      } else if (body.kind === 'conversation') {
        const prepared = prepareConversationCitation({
          sessionId: body.sessionId,
          turns: body.turns,
          scope: EVERY_TOPIC,
        });
        added = insertCitation(db, { ...prepared, pageId, createdBy: actor, basis }, now);
      } else if (body.kind === 'web') {
        added = citeWeb(
          db,
          { pageId, snapshotId: body.snapshotId, n: body.n, createdBy: actor, requestId: basis.messageId },
          now,
        );
      } else {
        throw new WikiInputError('invalid', 'kind is library, conversation or web');
      }
      const row = citationRow(db, added.citationId)!;
      return { citation: citationSummary(row, pageDisplayNumbers(db, pageId).get(row.id)) };
    },
    citationResult,
  );
}

const AUDIT = {
  save: ['wiki_hand_edit', 'wiki_block'],
  revert: ['wiki_revert', 'wiki_change'],
  cite: ['wiki_cite', 'wiki_page'],
  fetch: ['wiki_fetch_web', 'wiki_web'],
} as const;

export async function handleEditRoute(
  method: string,
  parts: readonly string[],
  req: http.IncomingMessage,
  res: http.ServerResponse,
  context: BoardRouteContext,
  deps: EditDeps,
): Promise<boolean> {
  const [head, id, action] = parts;
  const url = new URL(req.url ?? '/', 'http://board.invalid');
  if (method === 'GET') {
    if (head === 'pages' && id && action === 'changes' && parts.length === 3 && ID.test(id)) {
      const changes = listChanges(deps.db, id);
      if (!changes) endJson(res, 404, { error: 'not-found' });
      else endJson(res, 200, { changes } satisfies WikiChangesResponse);
      return true;
    }
    const query = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
    if (head === 'library' && id === 'search' && parts.length === 2) {
      endJson(res, 200, { hits: searchLibrary(deps.library(), query) });
      return true;
    }
    if (head === 'conversations' && id === 'search' && parts.length === 2) {
      endJson(res, 200, { hits: searchTurns(query) });
      return true;
    }
    return false;
  }
  const route =
    head === 'blocks' && parts.length === 2
      ? 'save'
      : head === 'changes' && parts.length === 3 && action === 'revert'
        ? 'revert'
        : head === 'pages' && parts.length === 3 && action === 'citations'
          ? 'cite'
          : head === 'web' && id === 'fetch' && parts.length === 2
            ? 'fetch'
            : null;
  if (!route) return false;
  if (method !== (route === 'save' ? 'PUT' : 'POST')) {
    endJson(res, 405, { error: 'method-not-allowed' });
    return true;
  }
  if (route !== 'fetch' && (!id || !ID.test(id))) {
    endJson(res, 404, { error: 'not-found' });
    return true;
  }
  const actor = writerOf(context);
  if (!actor) {
    endJson(res, 403, { error: 'website_login_required' });
    return true;
  }
  const body = await readJsonBody(req);
  if (!body) {
    endJson(res, 400, { error: 'invalid', message: 'The body is a JSON object' });
    return true;
  }
  const [auditAction, targetKind] = AUDIT[route];
  const operationId = typeof body.requestId === 'string' ? body.requestId.slice(0, 100) : null;
  const audit = (status: 'succeeded' | 'rejected', targetId: string, summary: string) =>
    context.recordAudit({
      actorKind: 'user',
      actorId: actor,
      action: auditAction,
      status,
      targetKind,
      targetId,
      operationId,
      summary,
    });
  try {
    let result: unknown;
    let targetId = route === 'fetch' ? 'web' : id!;
    if (route === 'save') {
      const input = { blockId: id!, version: body.version, segments: body.segments, requestId: body.requestId, actor };
      result = saveBlock(deps.db, input, deps.now);
    } else if (route === 'revert') {
      const input = { changeId: id!, sectionVersion: body.sectionVersion, requestId: body.requestId, actor };
      result = revertChange(deps.db, input, deps.now);
    } else if (route === 'cite') {
      result = addCitation(deps.db, deps.library(), id!, body, actor, deps.now);
    } else {
      const prior = deps.db
        .prepare(`SELECT result FROM panel_writes WHERE request_id = ? AND action = 'fetch-web'`)
        .get(requireRequestId(body.requestId)) as { result: string } | undefined;
      const fetched = prior
        ? replayPanelResult(prior.result, fetchWebResult)
        : await fetchWebSnapshot(deps.db, { url: body.url, actor }, deps.now, deps.fetchWeb);
      const write = { requestId: body.requestId, action: 'fetch-web', actor, target: 'web' };
      result = prior ? fetched : panelWrite(deps.db, write, deps.now, () => fetched, fetchWebResult);
      targetId = fetched.snapshotId;
    }
    audit('succeeded', targetId, `Wiki ${auditAction.slice(5).replace(/_/g, ' ')}`);
    endJson(res, 200, result);
  } catch (err) {
    if (!(err instanceof WikiInputError)) throw err;
    audit('rejected', route === 'fetch' ? 'web' : id!, err.code);
    endJson(res, WIKI_ERROR_STATUS[err.code], { error: err.code, message: err.message });
  }
  return true;
}
