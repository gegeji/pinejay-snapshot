import type Database from 'better-sqlite3';
import type http from 'node:http';

import type { BoardRoute, BoardRouteContext } from '../../shared/contracts/host-service.js';
import type {
  WikiLibraryParagraph,
  WikiPageBoardView,
  WikiSourceDoc,
} from '../../shared/contracts/shared/wiki-wire.js';
import { endJson, ID, readJsonBody, writerOf } from './board-http.js';
import { citationDetail } from './citations.js';
import {
  LODY_TOKEN_PREFIX,
  ingestStatus,
  issueToken,
  listIngests,
  listTokens,
  MAX_INGEST_BODY_BYTES,
  recordIngest,
  revertIngest,
  revokeToken,
  snapshotView,
  verifyToken,
} from './external.js';
import { WIKI_ERROR_STATUS } from './container-service.js';
import { handleEditRoute } from './edit-route.js';
import type { HandoffMode } from './chronicle-handoffs.js';
import { handoffBoardRoute } from './handoff-board.js';
import type { EntityLookup } from './page-entities.js';
import { sessionStillStored, topicName } from './conversations.js';
import type { Library } from './library.js';
import { pageSidebar, wikiNetwork, type ConversationResolver } from './network.js';
import { libraryCitationUses, listPages, readPage, WikiInputError } from './store.js';
import type { Suggestions } from './suggestions.js';
import type { WebFetcher } from './web-fetch.js';

export const WIKI_BOARD_PREFIX = '/api/runtime-board/wiki/';

export function sourceDoc(db: Database.Database, library: Library, docId: string): WikiSourceDoc | null {
  const listed = library.docById(docId);
  const doc = listed ? library.read(listed.docId) : null;
  if (!doc) return null;
  library.ensureBookIndexed(doc.book);
  const uses = libraryCitationUses(db, doc.path).map((use) => {
    const resolved = library.resolve({
      path: doc.path,
      n: Number(use.locator.n),
      fileDigest: String(use.locator.fileDigest),
      paragraphDigest: String(use.locator.paragraphDigest),
    });
    return {
      citationId: use.citationId,
      pageId: use.pageId,
      pageTitle: use.pageTitle,
      section: use.section,
      sentence: use.sentence,
      n: resolved.status === 'valid' ? resolved.n : null,
    };
  });
  const named = libraryCitationUses(db, doc.path).find((use) => typeof use.locator.bookTitle === 'string');
  const book = named ? String(named.locator.bookTitle) : doc.book;
  return { docId: doc.docId, book, title: doc.title ?? doc.path, paragraphs: doc.paragraphs, uses };
}

const CONVERSATIONS: ConversationResolver = { topic: topicName, stored: sessionStillStored };

export function isLodyIngestRoute(method: string, pathname: string): boolean {
  if (!pathname.startsWith(WIKI_BOARD_PREFIX)) return false;
  const parts = pathname.slice(WIKI_BOARD_PREFIX.length).split('/');
  if (parts[0] !== 'external') return false;
  return (
    (method === 'POST' && parts.length === 2 && parts[1] === 'ingest') ||
    (method === 'GET' && parts.length === 3 && parts[1] === 'ingests')
  );
}

function bearerSecret(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  return typeof auth === 'string' ? (/^Bearer\s+(\S+)$/i.exec(auth)?.[1] ?? null) : null;
}

async function lodySettingsRoute(
  db: Database.Database,
  now: Date,
  method: string,
  parts: readonly string[],
  req: http.IncomingMessage,
  res: http.ServerResponse,
  context: BoardRouteContext,
): Promise<boolean> {
  if (parts[0] !== 'external') return false;
  const [, head, id, action] = parts;
  if (method === 'GET' && parts.length === 2 && head === 'tokens') {
    endJson(res, 200, { tokens: listTokens(db) });
    return true;
  }
  if (method === 'GET' && parts.length === 2 && head === 'ingests') {
    endJson(res, 200, { ingests: listIngests(db, 50) });
    return true;
  }
  const issue = method === 'POST' && parts.length === 2 && head === 'tokens';
  const revoke = method === 'POST' && parts.length === 4 && head === 'tokens' && action === 'revoke';
  const undo = method === 'POST' && parts.length === 4 && head === 'ingests' && action === 'undo';
  if (!issue && !revoke && !undo) return false;
  if (context.bearer) {
    endJson(res, 403, { error: 'bearer_not_allowed' });
    return true;
  }
  if ((revoke || undo) && !ID.test(id ?? '')) {
    endJson(res, 404, { error: 'not-found' });
    return true;
  }
  const actor = writerOf(context);
  if (!actor) {
    endJson(res, 403, { error: 'website_login_required' });
    return true;
  }
  const auditAction = issue ? 'wiki_lody_token_issue' : revoke ? 'wiki_lody_token_revoke' : 'wiki_external_undo';
  try {
    let body: unknown;
    let target: string;
    if (issue) {
      const issued = issueToken(db, { label: 'Lody', actor }, now);
      body = issued;
      target = issued.token.id;
    } else if (revoke) {
      body = { token: revokeToken(db, id!, actor, now) };
      target = id!;
    } else {
      body = revertIngest(db, id!, actor, now);
      target = id!;
    }
    context.recordAudit({
      actorKind: 'user',
      actorId: actor,
      action: auditAction,
      status: 'succeeded',
      targetKind: issue || revoke ? 'wiki_lody_token' : 'wiki_external_ingest',
      targetId: target,
      operationId: null,
      summary: `Wiki ${auditAction.replace(/_/g, ' ')}`,
    });
    endJson(res, 200, body);
  } catch (err) {
    if (!(err instanceof WikiInputError)) throw err;
    context.recordAudit({
      actorKind: 'user',
      actorId: actor,
      action: auditAction,
      status: 'rejected',
      targetKind: issue || revoke ? 'wiki_lody_token' : 'wiki_external_ingest',
      targetId: id ?? null,
      operationId: null,
      summary: err.code,
    });
    endJson(res, WIKI_ERROR_STATUS[err.code], { error: err.code, message: err.message });
  }
  return true;
}

async function lodyIngestRoute(
  db: Database.Database,
  now: Date,
  method: string,
  parts: readonly string[],
  req: http.IncomingMessage,
  res: http.ServerResponse,
  context: BoardRouteContext,
): Promise<void> {
  if (context.listener !== 'local') {
    endJson(res, 404, { error: 'not-found' });
    return;
  }
  const token = verifyToken(db, bearerSecret(req), now);
  if (!token) {
    endJson(res, 401, { error: 'unauthorized', message: 'The Lody token is missing, wrong or revoked' });
    return;
  }
  if (method === 'GET') {
    const id = parts[2] ?? '';
    const view = ID.test(id) ? ingestStatus(db, id) : null;
    endJson(res, view ? 200 : 404, view ?? { error: 'not-found' });
    return;
  }
  const body = await readJsonBody(req, MAX_INGEST_BODY_BYTES);
  if (!body) {
    context.recordAudit({
      actorKind: 'system',
      actorId: `wiki-ingest-token:${token.id}`,
      action: 'wiki_external_ingest',
      status: 'rejected',
      targetKind: 'wiki_external_ingest',
      targetId: null,
      operationId: null,
      summary: 'body-too-large-or-not-json',
    });
    endJson(res, 400, {
      error: 'invalid',
      message: `The body is a JSON object of at most ${MAX_INGEST_BODY_BYTES} bytes`,
    });
    return;
  }
  try {
    const { created, ingest } = recordIngest(db, token, body, now);
    context.recordAudit({
      actorKind: 'system',
      actorId: `wiki-ingest-token:${token.id}`,
      action: 'wiki_external_ingest',
      status: 'succeeded',
      targetKind: 'wiki_external_ingest',
      targetId: ingest.ingestId,
      operationId: typeof body.requestId === 'string' ? body.requestId : null,
      summary: created ? 'Wiki external ingest queued' : 'Wiki external ingest repeated',
    });
    endJson(res, created ? 202 : 200, ingest);
  } catch (err) {
    if (err instanceof WikiInputError) {
      context.recordAudit({
        actorKind: 'system',
        actorId: `wiki-ingest-token:${token.id}`,
        action: 'wiki_external_ingest',
        status: 'rejected',
        targetKind: 'wiki_external_ingest',
        targetId: null,
        operationId: typeof body.requestId === 'string' ? body.requestId : null,
        summary: err.code,
      });
      endJson(res, WIKI_ERROR_STATUS[err.code], { error: err.code, message: err.message });
      return;
    }
    throw err;
  }
}

async function write(
  suggestions: Suggestions | undefined,
  now: Date,
  method: string,
  parts: readonly string[],
  req: http.IncomingMessage,
  res: http.ServerResponse,
  context: BoardRouteContext,
): Promise<void> {
  const [head, id, action] = parts;
  const create = head === 'pages' && parts.length === 3 && action === 'suggestions';
  const decide =
    head === 'suggestions' && parts.length === 3 && (action === 'accept' || action === 'reject' || action === 'redo');
  if (method !== 'POST' || !id || !ID.test(id) || (!create && !decide)) {
    endJson(res, method === 'POST' ? 404 : 405, { error: method === 'POST' ? 'not-found' : 'method-not-allowed' });
    return;
  }
  const actor = writerOf(context);
  if (!actor) {
    endJson(res, 403, { error: 'website_login_required' });
    return;
  }
  if (!suggestions) {
    endJson(res, 404, { error: 'not-found' });
    return;
  }
  const body = await readJsonBody(req);
  if (!body) {
    endJson(res, 400, { error: 'invalid', message: 'The body is a JSON object' });
    return;
  }
  const auditAction = create
    ? `wiki_${body.kind === 'find-source' ? 'find_source' : 'comment'}`
    : `wiki_comment_${action}`;
  try {
    const suggestion = create
      ? suggestions.create({ ...body, pageId: id, requestId: body.requestId, kind: body.kind }, actor, now)
      : action === 'redo'
        ? suggestions.redo(id, { requestId: body.requestId, attempts: body.attempts }, actor, now)
        : suggestions[action as 'accept' | 'reject'](
            id,
            { requestId: body.requestId, proposalId: body.proposalId },
            actor,
            now,
          );
    context.recordAudit({
      actorKind: 'user',
      actorId: actor,
      action: auditAction,
      status: 'succeeded',
      targetKind: 'wiki_suggestion',
      targetId: suggestion.id,
      operationId: typeof body.requestId === 'string' ? body.requestId : null,
      summary: `Wiki ${auditAction.replace(/_/g, ' ')}`,
    });
    endJson(res, 200, { suggestion });
  } catch (err) {
    if (err instanceof WikiInputError) {
      context.recordAudit({
        actorKind: 'user',
        actorId: actor,
        action: auditAction,
        status: 'rejected',
        targetKind: 'wiki_suggestion',
        targetId: id,
        operationId: typeof body.requestId === 'string' ? body.requestId : null,
        summary: err.code,
      });
      endJson(res, WIKI_ERROR_STATUS[err.code], { error: err.code, message: err.message });
      return;
    }
    throw err;
  }
}

export function createWikiBoardRoute(deps: {
  db: () => Database.Database;
  library: () => Library;
  conversations?: ConversationResolver;
  suggestions?: Suggestions;
  now?: () => Date;
  fetchWeb?: WebFetcher;
  handoffMode?: () => HandoffMode;
  entities?: () => EntityLookup | null;
}): BoardRoute {
  const conversations = deps.conversations ?? CONVERSATIONS;
  return {
    name: 'wiki',
    pathPrefix: WIKI_BOARD_PREFIX,
    endpoints: [
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/external/ingest',
        access: 'write',
        purpose: 'Hand in a Lody conversation for the wiki.',
        request: 'requestId and the conversation (recordIngest in extensions/wiki/external.ts)',
        response: '202 or 200 IngestView (extensions/wiki/external.ts)',
        auth: 'Local listener with a Lody token (Bearer pjw_...).',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/external/ingests/:id',
        access: 'read',
        purpose: 'Status of one Lody hand-in.',
        response: 'IngestView (extensions/wiki/external.ts)',
        auth: 'Local listener with a Lody token (Bearer pjw_...).',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/external/tokens',
        access: 'read',
        purpose: 'Lody tokens.',
        response: '{tokens: WikiLodyTokenView[]} (shared/contracts/shared/wiki-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/external/ingests',
        access: 'read',
        purpose: 'The 50 newest Lody hand-ins.',
        response: '{ingests: WikiLodyIngestView[]} (shared/contracts/shared/wiki-wire.ts)',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/external/tokens',
        access: 'write',
        purpose: 'Issue a Lody token, revoking the previous one.',
        response: '{token, secret, revoked}',
        auth: 'Refuses Bearer callers; needs the local listener or a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/external/tokens/:id/revoke',
        access: 'write',
        purpose: 'Revoke a Lody token.',
        response: '{token}',
        auth: 'Refuses Bearer callers; needs the local listener or a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/external/ingests/:id/undo',
        access: 'write',
        purpose: 'Undo what a Lody hand-in wrote.',
        response: 'RevertResult (extensions/wiki/external.ts)',
        auth: 'Refuses Bearer callers; needs the local listener or a person signed in on the website.',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/external/snapshots/:id',
        access: 'read',
        purpose: 'A saved web page snapshot.',
        response: 'WikiExternalSnapshotView (shared/contracts/shared/wiki-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/chronicle-handoffs',
        access: 'read',
        purpose: 'Conversations waiting to be handed to Chronicle.',
        response: 'WikiHandoffBoardView (shared/contracts/shared/wiki-wire.ts)',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/chronicle-handoffs/:action',
        access: 'write',
        purpose: 'Release, drop or revoke hand-offs; action is release, drop, revoke, release-all or drop-all.',
        request: 'requestId, keys (1-200, not for the -all actions)',
        response: '{released} | {dropped} | {revoked}',
        auth: 'Refuses Bearer callers; needs the local listener or a person signed in on the website.',
        example: '/api/runtime-board/wiki/chronicle-handoffs/release',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/pages',
        access: 'read',
        purpose: 'Wiki pages, optionally searched.',
        request: 'q',
        response: 'WikiPageListResponse (shared/contracts/shared/wiki-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/pages/:id',
        access: 'read',
        purpose: 'One wiki page with its sidebar.',
        response: 'WikiPageBoardView (shared/contracts/shared/wiki-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/pages/:id/changes',
        access: 'read',
        purpose: 'Edit history of a page.',
        response: 'WikiChangesResponse (shared/contracts/shared/wiki-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/pages/:id/suggestions',
        access: 'read',
        purpose: 'Comments and find-source requests on a page.',
        response: 'WikiSuggestionsResponse (shared/contracts/shared/wiki-wire.ts)',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/pages/:id/suggestions',
        access: 'write',
        purpose: 'Add a comment or a find-source request.',
        request: 'requestId, kind, paragraphId, start, end, citationId, comment',
        response: '{suggestion: WikiSuggestionView} (shared/contracts/shared/wiki-wire.ts)',
        auth: 'Writes need the local listener or a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/pages/:id/citations',
        access: 'write',
        purpose: 'Add a citation to a page.',
        request: 'requestId, kind (library, conversation or web), docId, n, sessionId, turns, snapshotId',
        response: '{citation: WikiCitationSummary}',
        auth: 'Writes need the local listener or a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/suggestions/:id/accept',
        access: 'write',
        purpose: 'Accept the proposal of a suggestion.',
        request: 'requestId, proposalId',
        response: '{suggestion: WikiSuggestionView} (shared/contracts/shared/wiki-wire.ts)',
        auth: 'Writes need the local listener or a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/suggestions/:id/reject',
        access: 'write',
        purpose: 'Reject the proposal of a suggestion.',
        request: 'requestId, proposalId',
        response: '{suggestion: WikiSuggestionView} (shared/contracts/shared/wiki-wire.ts)',
        auth: 'Writes need the local listener or a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/suggestions/:id/redo',
        access: 'write',
        purpose: 'Ask again for a proposal.',
        request: 'requestId, attempts',
        response: '{suggestion: WikiSuggestionView} (shared/contracts/shared/wiki-wire.ts)',
        auth: 'Writes need the local listener or a person signed in on the website.',
      },
      {
        method: 'PUT',
        path: '/api/runtime-board/wiki/blocks/:id',
        access: 'write',
        purpose: 'Save a paragraph edited by hand.',
        request: 'requestId, version, segments',
        response: 'SaveBlockResult (extensions/wiki/edits.ts)',
        auth: 'Writes need the local listener or a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/changes/:id/revert',
        access: 'write',
        purpose: 'Revert one change.',
        request: 'requestId, sectionVersion',
        response: '{changeId, sectionId, sectionVersion, pageVersion}',
        auth: 'Writes need the local listener or a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/wiki/web/fetch',
        access: 'write',
        purpose: 'Fetch and keep a web page for citing.',
        request: 'requestId, url',
        response: 'WikiWebFetchResult (shared/contracts/shared/wiki-wire.ts)',
        auth: 'Writes need the local listener or a person signed in on the website.',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/network',
        access: 'read',
        purpose: 'Links between wiki pages.',
        response: 'WikiNetworkResponse (shared/contracts/shared/wiki-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/citations/:id',
        access: 'read',
        purpose: 'One citation with its source.',
        response: 'WikiCitationDetail (shared/contracts/shared/wiki-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/library/search',
        access: 'read',
        purpose: 'Search the source library.',
        request: 'q',
        response: '{hits: WikiLibraryHitView[]}',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/conversations/search',
        access: 'read',
        purpose: 'Search conversations to cite.',
        request: 'q',
        response: '{hits: WikiConversationHitView[]}',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/library/paragraph',
        access: 'read',
        purpose: 'One paragraph of a library document.',
        request: 'doc, n',
        response: 'WikiLibraryParagraph (shared/contracts/shared/wiki-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/wiki/library/doc/:id',
        access: 'read',
        purpose: 'One library document.',
        response: 'WikiSourceDoc (shared/contracts/shared/wiki-wire.ts)',
      },
    ],
    publicDenied: isLodyIngestRoute,
    machineToken: { prefix: LODY_TOKEN_PREFIX, allows: isLodyIngestRoute },
    async handle(method, pathname, req, res, context) {
      if (!pathname.startsWith(WIKI_BOARD_PREFIX)) return false;
      const parts = pathname.slice(WIKI_BOARD_PREFIX.length).split('/');
      if (isLodyIngestRoute(method, pathname)) {
        await lodyIngestRoute(deps.db(), deps.now?.() ?? new Date(), method, parts, req, res, context);
        return true;
      }
      if (await lodySettingsRoute(deps.db(), deps.now?.() ?? new Date(), method, parts, req, res, context)) {
        return true;
      }
      const mode = deps.handoffMode?.() ?? 'off';
      if (await handoffBoardRoute(deps.db(), mode, deps.now?.() ?? new Date(), method, parts, req, res, context)) {
        return true;
      }
      const handled = await handleEditRoute(method, parts, req, res, context, {
        db: deps.db(),
        library: deps.library,
        now: deps.now?.() ?? new Date(),
        fetchWeb: deps.fetchWeb,
      });
      if (handled) return true;
      if (method !== 'GET') {
        await write(deps.suggestions, deps.now?.() ?? new Date(), method, parts, req, res, context);
        return true;
      }
      const url = new URL(req.url ?? pathname, 'http://board.invalid');
      const db = deps.db();
      const [head, id, extra] = parts;
      if (head === 'pages' && id && extra === 'suggestions' && parts.length === 3 && ID.test(id)) {
        endJson(res, 200, deps.suggestions ? deps.suggestions.list(id) : { suggestions: [], enabled: false });
        return true;
      }
      if (head === 'pages' && parts.length === 1) {
        endJson(res, 200, { pages: listPages(db, url.searchParams.get('q') ?? '') });
        return true;
      }
      if (head === 'network' && parts.length === 1) {
        endJson(res, 200, wikiNetwork(db));
        return true;
      }
      if (head === 'pages' && id && parts.length === 2 && ID.test(id)) {
        const page = readPage(db, id);
        if (!page) {
          endJson(res, 404, { error: 'not-found' });
          return true;
        }
        const body: WikiPageBoardView = {
          ...page,
          sidebar: pageSidebar(db, id, conversations, deps.entities?.() ?? null),
        };
        endJson(res, 200, body);
        return true;
      }
      if (head === 'external' && id === 'snapshots' && extra && parts.length === 3 && ID.test(extra)) {
        const snapshot = snapshotView(db, extra);
        endJson(res, snapshot ? 200 : 404, snapshot ?? { error: 'not-found' });
        return true;
      }
      if (head === 'citations' && id && parts.length === 2 && ID.test(id)) {
        const detail = citationDetail(db, deps.library(), id);
        endJson(res, detail ? 200 : 404, detail ?? { error: 'not-found' });
        return true;
      }
      if (head === 'library' && id === 'paragraph' && parts.length === 2) {
        const docId = url.searchParams.get('doc') ?? '';
        const n = Number(url.searchParams.get('n'));
        const listed = ID.test(docId) ? deps.library().docById(docId) : null;
        const doc = listed ? deps.library().read(listed.docId) : null;
        if (!doc || !Number.isInteger(n) || n < 0 || n >= doc.paragraphs.length) {
          endJson(res, 404, { error: 'not-found' });
          return true;
        }
        const body: WikiLibraryParagraph = {
          docId: doc.docId,
          n,
          total: doc.paragraphs.length,
          text: doc.paragraphs[n]!,
        };
        endJson(res, 200, body);
        return true;
      }
      if (head === 'library' && id === 'doc' && extra && parts.length === 3 && ID.test(extra)) {
        const doc = sourceDoc(db, deps.library(), extra);
        endJson(res, doc ? 200 : 404, doc ?? { error: 'not-found' });
        return true;
      }
      endJson(res, 404, { error: 'not-found' });
      return true;
    },
  };
}
