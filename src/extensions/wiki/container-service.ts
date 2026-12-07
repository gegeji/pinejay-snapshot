import type Database from 'better-sqlite3';
import http from 'node:http';

import { isOwner } from '../../core/permissions/db/user-roles.js';
import type { ContainerServiceIdentity } from '../../shared/contracts/host-service.js';
import type { HostModelCapabilities } from '../../shared/contracts/host-capabilities.js';
import { log } from '../../shared/log.js';
import type { Backfill } from './backfill.js';
import { noteLifeTurns, type HandoffMode } from './chronicle-handoffs.js';
import type { ChronicleReplay } from './chronicle-replay.js';
import { registeredPageEntities, setPageEntities, type EntityLookup } from './page-entities.js';
import type { External } from './external.js';
import { checkCitations } from './citation-check.js';
import {
  hostInboundRecord,
  hostTextCopyLookup,
  type HostInboundLookup,
  type HostTextCopyLookup,
} from './inbound-provenance.js';
import {
  citeConversation,
  citeLibrary,
  citeUnsourced,
  prepareConversationCitation,
  prepareLibraryCitation,
  type PreparedCitation,
} from './citations.js';
import {
  conversationScopeFor,
  locateSession,
  readConversation,
  readInboundChat,
  searchConversations,
  topicName,
} from './conversations.js';
import type { Library } from './library.js';
import {
  addQuestion,
  citationRow,
  createPage,
  sectionSentences,
  listPages,
  readPage,
  setRelated,
  WikiInputError,
  writeSection,
  type CitationRow,
  type WriteBasis,
} from './store.js';
import type { Suggestions } from './suggestions.js';

export const WIKI_PATH_PREFIX = '/wiki';
export const WIKI_PAGES_PATH_PREFIX = '/wiki-pages';
export const WIKI_READ_ONLY_OPS: ReadonlySet<string> = new Set(['list_pages', 'read_page']);
const MAX_BODY_BYTES = 256 * 1024;
const BASIS_MAX_AGE_MS = 24 * 60 * 60_000;
const READ_DOC_PAGE = 80;
const READ_CONVERSATION_PAGE = 40;

export interface WikiServiceDeps {
  readonly resolveBearerIdentity: (bearer: string) => ContainerServiceIdentity | null;
  readonly db: () => Database.Database;
  readonly library: () => Library;
  readonly isWikiGroup: (agentGroupId: string) => boolean;
  readonly readOnly?: boolean;
  readonly pathPrefix?: string;
  readonly entities?: () => EntityLookup | null;
  readonly handoffMode?: () => HandoffMode;
  readonly isOwner?: (userId: string) => boolean;
  readonly hostInbound?: HostInboundLookup;
  readonly hostTextCopy?: HostTextCopyLookup;
  readonly models: HostModelCapabilities;
  readonly backfill?: Pick<Backfill, 'basis' | 'supplementScope' | 'citeQuestion' | 'segmentOf'>;
  readonly suggestions?: Pick<Suggestions, 'basis' | 'proposeSection' | 'proposeSource' | 'finish' | 'sentencesCiting'>;
  readonly external?: Pick<External, 'basis' | 'cite' | 'noteQuestion' | 'snapshotTurns'>;
  readonly chronicle?: Pick<ChronicleReplay, 'basis' | 'material'>;
  readonly now?: () => Date;
}

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function bearer(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return null;
  return /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() || null;
}

class BodyError extends Error {}

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new BodyError('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        const value = text ? (JSON.parse(text) as unknown) : {};
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
        resolve(value as Record<string, unknown>);
      } catch {
        reject(new BodyError('body is not a JSON object'));
      }
    });
    req.on('error', reject);
  });
}

export const WIKI_ERROR_STATUS: Record<WikiInputError['code'], number> = {
  invalid: 400,
  'page-not-found': 404,
  'section-not-found': 404,
  'citation-not-found': 400,
  'question-not-found': 404,
  'foreign-citation': 400,
  'unsourced-sentence': 400,
  'stale-version': 409,
  'hand-edited': 409,
  'page-exists': 409,
  'source-not-found': 404,
  'basis-required': 400,
  'basis-rejected': 403,
  'unsupported-sentence': 422,
  'citation-check-unavailable': 503,
  'suggestion-not-found': 404,
  'suggestion-state': 409,
  'suggestions-off': 403,
  'suggestions-busy': 429,
  'url-refused': 400,
  'fetch-failed': 502,
  'request-reused': 409,
  'request-turn': 400,
};

export function checkBasis(
  identity: ContainerServiceIdentity,
  raw: unknown,
  deps: {
    isOwner: (userId: string) => boolean;
    now: Date;
    hostInbound: HostInboundLookup;
    backfill?: Pick<Backfill, 'basis'>;
    suggestions?: Pick<Suggestions, 'basis'>;
    external?: Pick<External, 'basis'>;
    chronicle?: Pick<ChronicleReplay, 'basis'>;
  },
): WriteBasis {
  const basis = raw as { messageId?: unknown; kind?: unknown; taskId?: unknown } | undefined;
  if (basis && typeof basis === 'object' && basis.kind === 'backfill') {
    if (!deps.backfill) throw new WikiInputError('basis-rejected', 'There is no backfill on this install');
    return deps.backfill.basis(identity, basis, deps.now);
  }
  if (basis && typeof basis === 'object' && basis.kind === 'suggestion') {
    if (!deps.suggestions) throw new WikiInputError('basis-rejected', 'There are no comments on this install');
    return deps.suggestions.basis(identity, basis, deps.now);
  }
  if (basis && typeof basis === 'object' && basis.kind === 'external') {
    if (!deps.external) throw new WikiInputError('basis-rejected', 'There is no external ingest on this install');
    return deps.external.basis(identity, basis, deps.now);
  }
  if (basis && typeof basis === 'object' && basis.kind === 'chronicle') {
    if (!deps.chronicle) throw new WikiInputError('basis-rejected', 'There are no chronicle runs on this install');
    return deps.chronicle.basis(identity, basis, deps.now);
  }
  const ref = typeof basis?.messageId === 'number' ? String(basis.messageId) : basis?.messageId;
  if (!basis || typeof ref !== 'string' || !ref) {
    throw new WikiInputError(
      'basis-required',
      'Every write needs basis: { messageId, kind }, where messageId is the id shown on the user message in this conversation that agreed to or asked for it',
    );
  }
  if (basis.kind !== 'agreed' && basis.kind !== 'requested') {
    throw new WikiInputError('basis-required', 'basis.kind is "agreed" or "requested"');
  }
  const location = { agentGroupId: identity.agentGroupId, sessionId: identity.sessionId };
  const row = readInboundChat(location, ref);
  if (!row) throw new WikiInputError('basis-rejected', 'The basis is not a user message of this conversation');
  const suffix = `:${identity.agentGroupId}`;
  const platformMessageId = row.id.endsWith(suffix) ? row.id.slice(0, -suffix.length) : row.id;
  const received = deps.hostInbound(identity.sessionId, platformMessageId);
  if (!received) {
    throw new WikiInputError(
      'basis-rejected',
      'The Host has no record of receiving this message from a channel for this conversation; only a message the user sent can be the basis',
    );
  }
  if (received.senderIsBot || !received.senderUserId || !deps.isOwner(received.senderUserId)) {
    throw new WikiInputError('basis-rejected', 'The basis message was not sent by the owner');
  }
  const at = Date.parse(received.receivedAt);
  if (!Number.isFinite(at) || deps.now.getTime() - at > BASIS_MAX_AGE_MS) {
    throw new WikiInputError('basis-rejected', 'The basis message is older than 24 hours; ask the user again');
  }
  return {
    kind: basis.kind,
    agentGroupId: identity.agentGroupId,
    sessionId: identity.sessionId,
    messageId: row.id,
    text: received.text.slice(0, 1000),
    at: new Date(at).toISOString(),
  };
}

function intArg(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new WikiInputError('invalid', 'expected an integer');
  return Math.min(Math.max(value, min), max);
}

function stringArg(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new WikiInputError('invalid', `${field} is required`);
  return value.trim();
}

const WRITES = new Set([
  'cite',
  'create_page',
  'write_section',
  'add_question',
  'cite_question',
  'set_related',
  'link_entities',
  'note_life_turns',
  'propose_section',
  'propose_source',
  'finish_job',
]);
const COMMENT_TASK_OPS = new Set(['cite', 'propose_section', 'propose_source', 'finish_job']);
const EXTERNAL_TASK_OPS = new Set([
  'cite',
  'create_page',
  'write_section',
  'add_question',
  'set_related',
  'link_entities',
  'note_life_turns',
]);

async function requireSupported(
  models: HostModelCapabilities,
  agentGroupId: string,
  pageId: unknown,
  sentences: readonly { text: string; citations: readonly CitationRow[] }[],
): Promise<void> {
  const started = Date.now();
  const check = await checkCitations(models, agentGroupId, sentences);
  log.info('Wiki citation check', {
    agentGroupId,
    pageId,
    sentences: sentences.length,
    outcome: check.ok ? 'supported' : check.reason,
    checked: check.ok ? check.checked : undefined,
    unsupported: !check.ok && check.reason === 'unsupported' ? check.problems.length : undefined,
    ms: Date.now() - started,
  });
  if (!check.ok && check.reason === 'unavailable') {
    throw new WikiInputError(
      'citation-check-unavailable',
      `The citation check could not run (${check.detail}); nothing was written. Try again later.`,
    );
  }
  if (!check.ok) {
    const lines = check.problems.map((problem) => `"${problem.sentence}": ${problem.missing}`).join('; ');
    throw new WikiInputError(
      'unsupported-sentence',
      `Nothing was written. These sentences say more than their cited sources: ${lines}. Rewrite them to what the sources say, cite a source that says it, or cite them as unsourced general knowledge.`,
    );
  }
}

export function createWikiServiceHandler(deps: WikiServiceDeps): http.RequestListener {
  const owner = deps.isOwner ?? isOwner;
  const clock = deps.now ?? (() => new Date());
  const prefix = deps.pathPrefix ?? WIKI_PATH_PREFIX;
  return (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://wiki.invalid');
      const token = bearer(req);
      const identity = token ? deps.resolveBearerIdentity(token) : null;
      if (!identity) {
        endJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      if (!deps.isWikiGroup(identity.agentGroupId)) {
        endJson(res, 403, { ok: false, error: 'The wiki is not available to this agent group' });
        return;
      }
      if (req.method !== 'POST' || !url.pathname.startsWith(`${prefix}/`)) {
        endJson(res, 404, { ok: false, error: 'not-found' });
        return;
      }
      const op = url.pathname.slice(prefix.length + 1);
      if (deps.readOnly && !WIKI_READ_ONLY_OPS.has(op)) {
        endJson(res, 403, {
          ok: false,
          code: 'read-only',
          error:
            'This agent group reads topic pages only (wiki_list_pages, wiki_read_page); it cannot write or read sources',
        });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readBody(req);
      } catch (err) {
        endJson(res, 400, { ok: false, error: err instanceof BodyError ? err.message : 'bad request' });
        return;
      }
      const db = deps.db();
      const now = clock();
      try {
        const basis = WRITES.has(op)
          ? checkBasis(identity, body.basis, {
              isOwner: owner,
              now,
              hostInbound: deps.hostInbound ?? hostInboundRecord,
              backfill: deps.backfill,
              suggestions: deps.suggestions,
              external: deps.external,
              chronicle: deps.chronicle,
            })
          : null;
        if (basis?.kind === 'chronicle' && op !== 'note_life_turns') {
          throw new WikiInputError(
            'basis-rejected',
            'A chronicle run only hands in turns with note_life_turns; it writes no page, question, related topic or citation',
          );
        }
        if (op === 'cite' && body.kind === 'external' && basis?.kind !== 'external') {
          throw new WikiInputError('basis-rejected', 'Only an ingest task the Host started cites a Lody conversation');
        }
        let supplementEpoch: number | undefined;
        if (basis?.kind === 'suggestion') {
          if (!COMMENT_TASK_OPS.has(op)) {
            throw new WikiInputError(
              'basis-rejected',
              'A comment task proposes a change for the user to accept; it cannot write the page itself',
            );
          }
          const commentPage = op === 'propose_source' ? citationRow(db, String(body.citationId))?.page_id : body.pageId;
          const ownPage = (
            db.prepare('SELECT page_id FROM suggestions WHERE id = ?').get(basis.suggestionId) as
              { page_id: string } | undefined
          )?.page_id;
          if (op !== 'finish_job' && commentPage !== ownPage) {
            throw new WikiInputError('basis-rejected', 'A comment task only works on the page the comment is about');
          }
        } else if (basis?.kind === 'external') {
          if (!EXTERNAL_TASK_OPS.has(op)) {
            throw new WikiInputError('basis-rejected', 'An ingest task writes pages; it cannot do this');
          }
          if (op === 'cite' && body.kind !== 'external' && body.kind !== 'unsourced') {
            throw new WikiInputError(
              'basis-rejected',
              'An ingest task cites only turns of its own snapshot (kind "external") or general knowledge (kind "unsourced")',
            );
          }
        } else if (basis && (op === 'propose_section' || op === 'propose_source' || op === 'finish_job')) {
          throw new WikiInputError('basis-required', 'Only a comment task the Host started hands in proposals');
        } else if (basis?.kind === 'backfill' && basis.supplement) {
          if (op !== 'cite' && op !== 'cite_question') {
            throw new WikiInputError(
              'basis-rejected',
              'A supplement task only adds conversation citations to the questions already registered; it cannot create pages, write sections, add questions or set related topics',
            );
          }
          if (op === 'cite') {
            const scope = deps.backfill!.supplementScope(basis);
            supplementEpoch = scope.epoch;
            if (body.kind !== 'conversation' || body.sessionId !== scope.sessionId) {
              throw new WikiInputError(
                'basis-rejected',
                `A supplement task only registers conversation citations of its own discussion, session ${scope.sessionId}`,
              );
            }
            if (typeof body.pageId !== 'string' || !scope.pageIds.has(body.pageId)) {
              throw new WikiInputError(
                'basis-rejected',
                'A supplement task only works on the pages its discussion’s backfill wrote',
              );
            }
          }
        } else if (basis && op === 'cite_question') {
          throw new WikiInputError(
            'basis-rejected',
            'Only a supplement task the Host started adds citations to a question that already exists',
          );
        }
        const createdBy = identity.agentGroupId;
        let result: unknown;
        switch (op) {
          case 'list_pages':
            result = { pages: listPages(db, typeof body.query === 'string' ? body.query : '') };
            break;
          case 'read_page': {
            const page = readPage(db, stringArg(body.pageId, 'pageId'));
            if (!page) throw new WikiInputError('page-not-found', `No page ${String(body.pageId)}`);
            result = { page, entities: registeredPageEntities(db, page.id) };
            break;
          }
          case 'list_books':
            result = { books: deps.library().books(typeof body.query === 'string' ? body.query : '') };
            break;
          case 'search_library':
            result = {
              hits: deps.library().search(stringArg(body.query, 'query'), {
                book: typeof body.book === 'string' && body.book ? body.book : undefined,
                limit: intArg(body.limit, 20, 1, 50),
              }),
            };
            break;
          case 'read_doc': {
            const library = deps.library();
            const listed =
              typeof body.docId === 'string'
                ? library.docById(body.docId)
                : library.docByPath(stringArg(body.path, 'path'));
            const doc = listed ? library.read(listed.docId) : null;
            if (!doc) throw new WikiInputError('source-not-found', 'No such library file');
            library.ensureBookIndexed(doc.book);
            const from = intArg(body.from, 0, 0, Math.max(0, doc.paragraphs.length - 1));
            const count = intArg(body.count, READ_DOC_PAGE, 1, 200);
            result = {
              docId: doc.docId,
              path: doc.path,
              book: doc.book,
              title: doc.title,
              total: doc.paragraphs.length,
              paragraphs: doc.paragraphs.slice(from, from + count).map((text, index) => ({ n: from + index, text })),
            };
            break;
          }
          case 'find_conversations':
            result = {
              hits: searchConversations(
                stringArg(body.query, 'query'),
                conversationScopeFor(identity.agentGroupId),
                intArg(body.limit, 20, 1, 50),
              ).map((hit) => ({
                sessionId: hit.sessionId,
                topic: hit.topic,
                dir: hit.turn.dir,
                seq: hit.turn.seq,
                role: hit.turn.role,
                timestamp: hit.turn.timestamp,
                text: hit.turn.text.slice(0, 400),
              })),
            };
            break;
          case 'read_conversation': {
            const location = locateSession(
              stringArg(body.sessionId, 'sessionId'),
              conversationScopeFor(identity.agentGroupId),
            );
            const turns = location ? readConversation(location) : null;
            if (!location || !turns)
              throw new WikiInputError('source-not-found', `No conversation ${String(body.sessionId)}`);
            const limit = intArg(body.limit, READ_CONVERSATION_PAGE, 1, 100);
            const from =
              body.from === undefined ? Math.max(0, turns.length - limit) : intArg(body.from, 0, 0, turns.length);
            result = {
              sessionId: location.sessionId,
              topic: topicName(location.agentGroupId),
              total: turns.length,
              from,
              turns: turns.slice(from, from + limit).map((turn) => ({
                dir: turn.dir,
                seq: turn.seq,
                messageId: turn.messageId,
                role: turn.role,
                timestamp: turn.timestamp,
                text: turn.text,
              })),
            };
            break;
          }
          case 'cite': {
            if (body.kind === 'library') {
              result = citeLibrary(
                db,
                deps.library(),
                { ...body, pageId: body.pageId, path: body.path, n: body.n, basis: basis!, createdBy },
                now,
              );
            } else if (body.kind === 'conversation') {
              result = citeConversation(
                db,
                {
                  pageId: body.pageId,
                  sessionId: body.sessionId,
                  turns: body.turns,
                  label: body.label,
                  basis: basis!,
                  createdBy,
                  requiredEpoch: supplementEpoch,
                  scope: conversationScopeFor(identity.agentGroupId),
                },
                now,
              );
            } else if (body.kind === 'unsourced') {
              result = citeUnsourced(db, { pageId: body.pageId, note: body.note, basis: basis!, createdBy }, now);
            } else if (body.kind === 'external') {
              result = deps.external!.cite(basis!, { pageId: body.pageId, positions: body.positions, createdBy }, now);
            } else {
              throw new WikiInputError('invalid', 'kind is library, conversation, unsourced or external');
            }
            break;
          }
          case 'create_page':
            result = createPage(db, { title: body.title, subtitle: body.subtitle, basis: basis! }, now);
            break;
          case 'propose_section': {
            const sentences = sectionSentences(db, body.pageId, body.paragraphs);
            await requireSupported(deps.models, identity.agentGroupId, body.pageId, sentences);
            result = deps.suggestions!.proposeSection(
              basis!,
              {
                pageId: body.pageId,
                sectionId: body.sectionId,
                baseVersion: body.baseVersion,
                heading: body.heading,
                paragraphs: body.paragraphs,
                summary: body.summary,
              },
              now,
            );
            break;
          }
          case 'propose_source': {
            const unsourced = citationRow(db, String(body.citationId));
            if (!unsourced || unsourced.kind !== 'unsourced') {
              throw new WikiInputError('citation-not-found', 'citationId is the unsourced citation the task names');
            }
            let prepared: PreparedCitation;
            if (body.kind === 'library') {
              prepared = prepareLibraryCitation(deps.library(), {
                path: body.path,
                n: body.n,
                bookTitle: body.bookTitle,
              });
            } else if (body.kind === 'conversation') {
              prepared = prepareConversationCitation({
                sessionId: body.sessionId,
                turns: body.turns,
                label: body.label,
                scope: conversationScopeFor(identity.agentGroupId),
              });
            } else throw new WikiInputError('invalid', 'kind is library or conversation');
            const found: CitationRow = {
              ...unsourced,
              kind: prepared.kind,
              title: prepared.title,
              quoted: prepared.quoted,
            };
            const sentences = deps.suggestions!.sentencesCiting(unsourced.page_id, unsourced.id).map((sentence) => ({
              text: sentence.text,
              citations: sentence.citations.map((citation) => (citation.id === unsourced.id ? found : citation)),
            }));
            await requireSupported(deps.models, identity.agentGroupId, unsourced.page_id, sentences);
            result = deps.suggestions!.proposeSource(
              basis!,
              { citationId: body.citationId, summary: body.summary, prepared },
              now,
            );
            break;
          }
          case 'finish_job':
            result = deps.suggestions!.finish(basis!, body.reason, now);
            break;
          case 'write_section': {
            const sentences = sectionSentences(db, body.pageId, body.paragraphs);
            await requireSupported(deps.models, identity.agentGroupId, body.pageId, sentences);
            result = writeSection(
              db,
              {
                pageId: body.pageId,
                sectionId: body.sectionId,
                baseVersion: body.baseVersion,
                heading: body.heading,
                paragraphs: body.paragraphs,
                summary: body.summary,
                basis: basis!,
              },
              now,
            );
            break;
          }
          case 'add_question':
            result = addQuestion(
              db,
              {
                pageId: body.pageId,
                askedOn: body.askedOn,
                question: body.question,
                answered: body.answered,
                answer: body.answer,
                citations: body.citations,
                basis: basis!,
              },
              now,
            );
            if (basis!.kind === 'external')
              deps.external!.noteQuestion(basis!, (result as { questionId: string }).questionId);
            break;
          case 'cite_question':
            result = deps.backfill!.citeQuestion(
              basis!,
              { questionId: body.questionId, citations: body.citations },
              now,
            );
            break;
          case 'set_related':
            result = setRelated(db, { pageId: body.pageId, related: body.related, basis: basis! }, now);
            break;
          case 'link_entities':
            result = setPageEntities(
              db,
              { pageId: body.pageId, entities: body.entities },
              deps.entities?.() ?? null,
              now,
            );
            break;
          case 'note_life_turns':
            result = noteLifeTurns(identity, basis!, body, {
              db,
              mode: deps.handoffMode?.() ?? 'off',
              isOwner: owner,
              hostTextCopy: deps.hostTextCopy ?? hostTextCopyLookup,
              backfill: deps.backfill,
              external: deps.external,
              chronicle: deps.chronicle,
              now,
            });
            break;
          default:
            endJson(res, 404, { ok: false, error: `Unknown wiki operation ${op}` });
            return;
        }
        endJson(res, 200, { ok: true, ...(result as object) });
      } catch (err) {
        if (err instanceof WikiInputError) {
          endJson(res, WIKI_ERROR_STATUS[err.code], { ok: false, code: err.code, error: err.message });
          return;
        }
        log.error('Wiki service request failed', { op, err });
        endJson(res, 500, { ok: false, error: 'internal error' });
      }
    })();
  };
}
