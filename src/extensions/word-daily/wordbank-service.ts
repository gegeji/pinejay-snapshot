import http from 'node:http';

import { isOwner } from '../../core/permissions/db/user-roles.js';
import type { HostModelCapabilities } from '../../shared/contracts/host-capabilities.js';
import type { ContainerServiceIdentity } from '../../shared/contracts/host-service.js';
import { log } from '../../shared/log.js';
import { checkBasis } from '../wiki/container-service.js';
import { readConversation, type ConversationTurn } from '../wiki/conversations.js';
import {
  hostInboundRecord,
  hostTextCopyLookup,
  type HostInboundLookup,
  type HostTextCopyLookup,
} from '../wiki/inbound-provenance.js';
import type { Library } from '../wiki/library.js';
import { WikiInputError } from '../wiki/store.js';
import {
  BACKFILL_SWITCHED_OFF,
  BackfillRefused,
  type BackfillScope,
  type WordbankBackfill,
} from './wordbank-backfill.js';
import { checkPhrases, type PhraseCheckItem } from './wordbank-check.js';
import { checkDiscussed, type DiscussedCheckItem } from './wordbank-discussed-check.js';
import { hostDeliveredText, type DeliveredTextLookup } from './wordbank-delivered-text.js';
import { checkMaterial, windowTurns, type CheckMaterial, type PhraseNeedles } from './wordbank-check-material.js';
import {
  appendEntries,
  findExisting,
  findSameSource,
  readEntries,
  sourceKey,
  type CheckedEntry,
  type ExistingMatch,
  type WordbankOrigin,
  type WordbankSourceRef,
} from './wordbank-store.js';

export const WORDBANK_PATH_PREFIX = '/wordbank';
export const CHECK_UNAVAILABLE = '核对暂时不可用，停止本次补回';
const MAX_BODY_BYTES = 256 * 1024;
export const MAX_BATCH = 30;
const MAX_LOOKUP = 50;
const MAX_FIELD = 2000;
const MAX_EXPRESSION = 200;

export interface WordbankServiceDeps {
  readonly resolveBearerIdentity: (bearer: string) => ContainerServiceIdentity | null;
  readonly isWordbankGroup: (agentGroupId: string) => boolean;
  readonly root: () => string;
  readonly library: () => Library | null;
  readonly models: HostModelCapabilities;
  readonly queue: <T>(work: () => T | Promise<T>) => Promise<T>;
  readonly isOwner?: (userId: string) => boolean;
  readonly hostInbound?: HostInboundLookup;
  readonly hostTextCopy?: HostTextCopyLookup;
  readonly conversation?: (location: { agentGroupId: string; sessionId: string }) => ConversationTurn[] | null;
  readonly backfill?: Pick<
    WordbankBackfill,
    'servesRun' | 'stopRunIfSwitchedOff' | 'basis' | 'noteSaved' | 'finish' | 'markCheckUnavailable'
  >;
  readonly deliveredText?: DeliveredTextLookup;
  readonly now?: () => Date;
}

class WordbankError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const BASIS_STATUS: Record<string, number> = { 'basis-required': 400, 'basis-rejected': 403 };

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function bearer(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return null;
  return /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() || null;
}

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new WordbankError(413, 'invalid', 'body too large'));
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
        reject(new WordbankError(400, 'invalid', 'body is not a JSON object'));
      }
    });
    req.on('error', reject);
  });
}

function text(value: unknown, field: string, { required = false, max = MAX_FIELD } = {}): string {
  if (value === undefined || value === null) {
    if (required) throw new WordbankError(400, 'invalid', `${field} is required`);
    return '';
  }
  if (typeof value !== 'string') throw new WordbankError(400, 'invalid', `${field} is a string`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new WordbankError(400, 'invalid', `${field} is required`);
  if (trimmed.length > max) throw new WordbankError(400, 'invalid', `${field} is longer than ${max} characters`);
  return trimmed;
}

function seqArg(value: unknown, field: string): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
    throw new WordbankError(400, 'invalid', `${field} is the id shown on a message of this conversation`);
  }
  return n;
}

interface Located {
  readonly index: number;
  readonly entry: Omit<CheckedEntry, 'quote' | 'matchedText' | 'matchType'>;
  readonly passage: string;
  readonly asked: ConversationTurn;
}

type Outcome =
  | { index: number; expression: string; status: 'saved'; id: string }
  | { index: number; expression: string; status: 'existing'; id: string; source: string }
  | { index: number; expression: string; status: 'rejected'; reason: string };

class PhraseRefused extends Error {}

function existingSource(match: ExistingMatch): string {
  return [match.sourceTitle, match.sourceLocation].filter(Boolean).join(' · ');
}

export function createWordbankServiceHandler(deps: WordbankServiceDeps): http.RequestListener {
  const owner = deps.isOwner ?? isOwner;
  const clock = deps.now ?? (() => new Date());
  const conversation = deps.conversation ?? readConversation;
  const textCopy = deps.hostTextCopy ?? hostTextCopyLookup;
  const delivered = deps.deliveredText ?? hostDeliveredText;

  interface Discussion {
    readonly location: { agentGroupId: string; sessionId: string };
    readonly turns: readonly ConversationTurn[];
    readonly sessionTextFallback: boolean;
    readonly origin: WordbankOrigin;
    readonly backfill: BackfillScope | null;
  }

  function outsideDiscussion(discussion: Discussion, reason: string): never {
    if (discussion.backfill) {
      throw new WordbankError(
        403,
        'source-out-of-range',
        `${reason}：补回只能引用这一段讨论里截止时刻之前的轮次（${discussion.backfill.segmentKey}）`,
      );
    }
    throw new PhraseRefused(reason);
  }

  function exchange(
    discussion: Discussion,
    asked: ConversationTurn,
    needles: PhraseNeedles,
  ): { material: CheckMaterial; replyFromSession: number } {
    let replyFromSession = 0;
    const window = windowTurns(discussion.turns, discussion.turns.indexOf(asked), (turn) => {
      if (turn.dir === 'in') return userText(discussion, turn) ?? '';
      const copy = delivered(discussion.location, turn.messageId);
      if (copy === null) replyFromSession += 1;
      return copy ?? turn.text;
    });
    return { material: checkMaterial(window, 0, needles), replyFromSession };
  }

  function userText(discussion: Discussion, turn: ConversationTurn): string | null {
    const copy = textCopy(discussion.location, turn.messageId);
    if (copy && copy.text.trim()) return copy.text;
    return discussion.sessionTextFallback && turn.text.trim() ? turn.text : null;
  }

  function resolveSource(
    raw: unknown,
    discussion: Discussion,
  ): { ref: WordbankSourceRef; passage: string; title: string; publication: string; location: string } {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    if (source?.kind === 'library') {
      const relPath = text(source.path, 'source.path', { required: true, max: 1000 });
      const library = deps.library();
      if (!library) throw new PhraseRefused('书库现在打不开');
      const listed = library.docByPath(relPath);
      const doc = listed ? library.read(listed.docId) : null;
      if (!doc) throw new PhraseRefused(`书库文件清单里没有 ${relPath}`);
      const n = source.n;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n >= doc.paragraphs.length) {
        throw new PhraseRefused(`${relPath} 没有第 ${String(n)} 段（共 ${doc.paragraphs.length} 段）`);
      }
      return {
        ref: { kind: 'library', path: doc.path, n },
        passage: doc.paragraphs[n]!,
        title: doc.title ?? doc.path,
        publication: doc.book,
        location: `${doc.path} ¶${n}`,
      };
    }
    if (source?.kind === 'conversation') {
      if (source.dir !== undefined && source.dir !== 'in') {
        throw new WordbankError(400, 'invalid', 'A conversation source is a user message: { kind, seq }');
      }
      const seq = seqArg(source.seq, 'source.seq');
      const turn = discussion.turns.find((candidate) => candidate.dir === 'in' && candidate.seq === seq);
      if (!turn) outsideDiscussion(discussion, `这段对话里没有第 ${seq} 条用户消息`);
      const passage = userText(discussion, turn);
      if (!passage) throw new PhraseRefused(`Host 没有第 ${seq} 条消息的原文，不能作出处`);
      return {
        ref: { kind: 'conversation', sessionId: discussion.location.sessionId, dir: 'in', seq },
        passage,
        title: text(source.title, 'source.title', { max: 300 }) || 'conversation',
        publication: '',
        location: `conversation message ${seq}`,
      };
    }
    throw new WordbankError(400, 'invalid', 'source.kind is "library" or "conversation"');
  }

  function backfillScope(identity: ContainerServiceIdentity, rawBasis: unknown, now: Date): BackfillScope {
    if (!deps.backfill) throw new WordbankError(403, 'basis-rejected', 'There is no phrase backfill on this install');
    try {
      return deps.backfill.basis(identity, rawBasis as { taskId?: unknown }, now);
    } catch (err) {
      if (err instanceof BackfillRefused) throw new WordbankError(403, 'basis-rejected', err.message);
      throw err;
    }
  }

  function backfillDiscussion(scope: BackfillScope): Discussion {
    const location = { agentGroupId: scope.agentGroupId, sessionId: scope.sessionId };
    const turns = conversation(location);
    if (!turns) throw new WordbankError(404, 'source-not-found', 'The discussion is no longer stored');
    return {
      location,
      turns: turns.filter(
        (turn, index) =>
          turn.epoch === scope.epoch &&
          index >= scope.turnFrom &&
          index < scope.turnTo &&
          Date.parse(turn.timestamp) <= Date.parse(scope.until),
      ),
      sessionTextFallback: true,
      origin: 'backfill',
      backfill: scope,
    };
  }

  async function discussionFor(
    identity: ContainerServiceIdentity,
    rawBasis: { kind?: unknown } | undefined,
    now: Date,
  ): Promise<Discussion> {
    if (rawBasis && typeof rawBasis === 'object' && rawBasis.kind === 'backfill') {
      return backfillDiscussion(backfillScope(identity, rawBasis, now));
    }
    if (!deps.isWordbankGroup(identity.agentGroupId)) {
      throw new WordbankError(403, 'basis-rejected', 'This run writes only with its backfill basis');
    }
    if (!rawBasis || typeof rawBasis !== 'object' || (rawBasis.kind !== 'agreed' && rawBasis.kind !== 'requested')) {
      throw new WordbankError(
        400,
        'basis-required',
        'basis is { messageId, kind }: the id shown on the user message that agreed ("agreed") or asked ("requested")',
      );
    }
    let basis;
    try {
      basis = checkBasis(identity, rawBasis, {
        isOwner: owner,
        now,
        hostInbound: deps.hostInbound ?? hostInboundRecord,
      });
    } catch (err) {
      if (err instanceof WikiInputError) throw new WordbankError(BASIS_STATUS[err.code] ?? 400, err.code, err.message);
      throw err;
    }
    const location = { agentGroupId: identity.agentGroupId, sessionId: identity.sessionId };
    const turns = conversation(location);
    if (!turns) throw new WordbankError(404, 'source-not-found', 'This conversation is no longer stored');
    return {
      location,
      turns,
      sessionTextFallback: false,
      origin: /^\s*\/word\b/i.test(basis.text) ? 'word' : 'discussion',
      backfill: null,
    };
  }

  async function note(identity: ContainerServiceIdentity, body: Record<string, unknown>, now: Date) {
    const root = deps.root();
    if (!root) throw new WordbankError(503, 'unavailable', 'This installation has no wordbank (no knowledge base)');
    const discussion = await discussionFor(identity, body.basis as { kind?: unknown } | undefined, now);
    const { origin, turns } = discussion;
    const entries = body.entries;
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_BATCH) {
      throw new WordbankError(400, 'invalid', `entries is a list of 1 to ${MAX_BATCH} phrases`);
    }

    const current = readEntries(root);
    const outcomes: Outcome[] = [];
    const located: Located[] = [];
    entries.forEach((raw, index) => {
      const entry = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const expression = text(entry.expression, `entries[${index}].expression`, {
        required: true,
        max: MAX_EXPRESSION,
      });
      try {
        const askedSeq = seqArg(entry.askedSeq, `entries[${index}].askedSeq`);
        const asked = turns.find((turn) => turn.dir === 'in' && turn.seq === askedSeq);
        if (!asked) outsideDiscussion(discussion, `askedSeq ${askedSeq} 不是这段对话里的用户消息`);
        const source = resolveSource(entry.source, discussion);
        const known = findSameSource(current, expression, source.ref);
        if (known) {
          outcomes.push({ index, expression, status: 'existing', id: known.id, source: existingSource(known) });
          return;
        }
        const tags = Array.isArray(entry.tags)
          ? entry.tags.filter((tag): tag is string => typeof tag === 'string' && !!tag.trim()).map((tag) => tag.trim())
          : [];
        located.push({
          index,
          passage: source.passage,
          asked,
          entry: {
            expression,
            requestedExpression:
              text(entry.requested_expression, `entries[${index}].requested_expression`, { max: MAX_EXPRESSION }) ||
              expression,
            language: text(entry.language, `entries[${index}].language`, { max: 20 }),
            topic: text(entry.topic, `entries[${index}].topic`, { max: 120 }),
            meaning: text(entry.meaning, `entries[${index}].meaning`),
            explanation: text(entry.explanation, `entries[${index}].explanation`),
            simpleRewrite: text(entry.simple_rewrite, `entries[${index}].simple_rewrite`),
            tags: tags.slice(0, 12),
            source: {
              title: source.title,
              publication: source.publication,
              location: source.location,
              ref: source.ref,
            },
            origin,
            conversation: { sessionId: discussion.location.sessionId, epoch: asked.epoch, seq: askedSeq },
          },
        });
      } catch (err) {
        if (!(err instanceof PhraseRefused)) throw err;
        outcomes.push({ index, expression, status: 'rejected', reason: err.message });
      }
    });

    const checked: { index: number; entry: CheckedEntry }[] = [];
    if (located.length > 0) {
      const items: PhraseCheckItem[] = located.map((item) => ({
        expression: item.entry.expression,
        passage: item.passage,
      }));
      const started = Date.now();
      const check = await checkPhrases(deps.models, identity.agentGroupId, items);
      log.info('Wordbank phrase check', {
        agentGroupId: identity.agentGroupId,
        phrases: items.length,
        outcome: check.ok ? 'checked' : 'unavailable',
        refused: check.ok ? check.verdicts.filter((verdict) => !verdict.found).length : undefined,
        ms: Date.now() - started,
      });
      if (!check.ok && discussion.backfill) {
        deps.backfill?.markCheckUnavailable(discussion.backfill, `quote check: ${check.detail}`);
      }
      located.forEach((item, i) => {
        if (!check.ok) {
          outcomes.push({
            index: item.index,
            expression: item.entry.expression,
            status: 'rejected',
            reason: discussion.backfill
              ? `${CHECK_UNAVAILABLE}（原句核对：${check.detail}）`
              : `核对没能运行（${check.detail}），这一条没有写入，稍后再试`,
          });
          return;
        }
        const verdict = check.verdicts[i]!;
        if (!verdict.found) {
          outcomes.push({
            index: item.index,
            expression: item.entry.expression,
            status: 'rejected',
            reason: `原句里找不到这个词组：${verdict.reason}`,
          });
          return;
        }
        checked.push({
          index: item.index,
          entry: {
            ...item.entry,
            quote: verdict.quote,
            matchedText: verdict.matchedText,
            matchType: verdict.matchType,
          },
        });
      });
    }

    if (discussion.backfill && checked.length > 0) {
      const askedOf = new Map(located.map((item) => [item.index, item.asked]));
      let replyFromSession = 0;
      const picked: Record<string, number> = {};
      const items: DiscussedCheckItem[] = checked.map((item) => {
        const { material, replyFromSession: fromSession } = exchange(discussion, askedOf.get(item.index)!, {
          expression: item.entry.expression,
          requestedExpression: item.entry.requestedExpression,
          matchedText: item.entry.matchedText,
          quote: item.entry.quote,
        });
        replyFromSession += fromSession;
        picked[material.picked] = (picked[material.picked] ?? 0) + 1;
        return {
          expression: item.entry.expression,
          question: material.question,
          reply: material.reply,
          picked: material.picked,
          forms: [item.entry.requestedExpression, item.entry.matchedText].filter(Boolean),
        };
      });
      const started = Date.now();
      const check = await checkDiscussed(deps.models, identity.agentGroupId, items);
      log.info('Wordbank discussion check', {
        agentGroupId: identity.agentGroupId,
        segment: discussion.backfill.segmentKey,
        phrases: items.length,
        replyFromSession,
        picked,
        outcome: check.ok ? 'checked' : 'unavailable',
        refused: check.ok ? check.verdicts.filter((verdict) => !verdict.discussed).length : undefined,
        ms: Date.now() - started,
      });
      const passed: typeof checked = [];
      checked.forEach((item, i) => {
        const verdict = check.ok ? check.verdicts[i]! : null;
        if (verdict?.discussed) {
          passed.push(item);
          return;
        }
        outcomes.push({
          index: item.index,
          expression: item.entry.expression,
          status: 'rejected',
          reason: !check.ok
            ? `${CHECK_UNAVAILABLE}（讨论核对：${check.detail}）`
            : `这一轮没有把它当措辞问过或当语言点讲过：${verdict && !verdict.discussed ? verdict.reason : ''}`,
        });
      });
      if (!check.ok) deps.backfill?.markCheckUnavailable(discussion.backfill, `discussion check: ${check.detail}`);
      checked.splice(0, checked.length, ...passed);
    }

    let totalEntries = current.length;
    if (checked.length > 0) {
      const written = await deps.queue(() =>
        appendEntries(
          root,
          checked.map((item) => item.entry),
          now,
        ),
      );
      totalEntries = written.totalEntries;
      checked.forEach((item, i) => {
        const result = written.outcomes[i]!;
        outcomes.push(
          result.status === 'saved'
            ? { index: item.index, expression: item.entry.expression, status: 'saved', id: result.entry.id }
            : {
                index: item.index,
                expression: item.entry.expression,
                status: 'existing',
                id: result.match.id,
                source: existingSource(result.match),
              },
        );
      });
    }
    outcomes.sort((a, b) => a.index - b.index);
    if (discussion.backfill) {
      deps.backfill?.noteSaved(discussion.backfill, outcomes.filter((outcome) => outcome.status === 'saved').length);
    }
    log.info('Wordbank note', {
      agentGroupId: identity.agentGroupId,
      sessionId: identity.sessionId,
      origin,
      segment: discussion.backfill?.segmentKey,
      saved: outcomes.filter((outcome) => outcome.status === 'saved').length,
      existing: outcomes.filter((outcome) => outcome.status === 'existing').length,
      rejected: outcomes.filter((outcome) => outcome.status === 'rejected').length,
    });
    return {
      saved: outcomes.filter((outcome) => outcome.status === 'saved').length,
      totalEntries,
      results: outcomes,
    };
  }

  function lookup(identity: ContainerServiceIdentity, body: Record<string, unknown>) {
    const root = deps.root();
    if (!root) throw new WordbankError(503, 'unavailable', 'This installation has no wordbank (no knowledge base)');
    const expressions = body.expressions;
    if (
      !Array.isArray(expressions) ||
      expressions.length === 0 ||
      expressions.length > MAX_LOOKUP ||
      expressions.some((value) => typeof value !== 'string' || !value.trim())
    ) {
      throw new WordbankError(400, 'invalid', `expressions is a list of 1 to ${MAX_LOOKUP} phrases`);
    }
    const sameAs = (() => {
      const source = body.source as Record<string, unknown> | undefined;
      if (!source || typeof source !== 'object') return null;
      if (source.kind === 'library' && typeof source.path === 'string') return `library:${source.path}`;
      if (source.kind === 'conversation') return `conversation:${identity.sessionId}`;
      return null;
    })();
    const entries = readEntries(root);
    return {
      results: (expressions as string[]).map((expression) => ({
        expression,
        existing: findExisting(entries, expression)
          .slice(0, 10)
          .map((match) => ({
            id: match.id,
            expression: match.expression,
            createdAt: match.createdAt,
            source: existingSource(match),
            sameSource: sameAs && match.sourceRef ? sourceKey(match.sourceRef) === sameAs : null,
          })),
      })),
    };
  }

  function findSource(body: Record<string, unknown>) {
    const library = deps.library();
    if (!library) throw new WordbankError(503, 'unavailable', 'The book library cannot be opened');
    const query = text(body.query, 'query', { required: true, max: 300 });
    const book = text(body.book, 'book', { max: 300 }) || undefined;
    const limit = typeof body.limit === 'number' && Number.isInteger(body.limit) ? body.limit : 10;
    return {
      hits: library
        .search(query, { book, limit })
        .filter((hit) => hit.n !== null)
        .map((hit) => ({ path: hit.path, book: hit.book, title: hit.title, n: hit.n, text: hit.text?.slice(0, 600) })),
    };
  }

  function readDiscussion(identity: ContainerServiceIdentity, body: Record<string, unknown>, now: Date) {
    const discussion = backfillDiscussion(backfillScope(identity, body.basis, now));
    const limit =
      typeof body.limit === 'number' && Number.isInteger(body.limit) ? Math.min(Math.max(body.limit, 1), 100) : 60;
    const from = typeof body.from === 'number' && Number.isInteger(body.from) ? Math.max(body.from, 0) : 0;
    return {
      sessionId: discussion.location.sessionId,
      total: discussion.turns.length,
      from,
      turns: discussion.turns.slice(from, from + limit).map((turn) => ({
        dir: turn.dir,
        seq: turn.seq,
        role: turn.role,
        timestamp: turn.timestamp,
        text: turn.dir === 'in' ? (userText(discussion, turn) ?? '') : turn.text,
      })),
    };
  }

  function backfillDone(identity: ContainerServiceIdentity, body: Record<string, unknown>, now: Date) {
    const scope = backfillScope(identity, body.basis, now);
    deps.backfill!.finish(scope, text(body.note, 'note', { required: true, max: 1000 }));
    return { recorded: true };
  }

  return (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://wordbank.invalid');
      const token = bearer(req);
      const identity = token ? deps.resolveBearerIdentity(token) : null;
      if (!identity) {
        endJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      if (!deps.isWordbankGroup(identity.agentGroupId) && !deps.backfill?.servesRun(identity)) {
        if (deps.backfill?.stopRunIfSwitchedOff(identity)) {
          endJson(res, 403, { ok: false, error: BACKFILL_SWITCHED_OFF, code: 'basis-rejected' });
          return;
        }
        endJson(res, 403, { ok: false, error: 'The wordbank is not available to this agent group' });
        return;
      }
      if (req.method !== 'POST' || !url.pathname.startsWith(`${WORDBANK_PATH_PREFIX}/`)) {
        endJson(res, 404, { ok: false, error: 'not-found' });
        return;
      }
      const op = url.pathname.slice(WORDBANK_PATH_PREFIX.length + 1);
      try {
        const body = await readBody(req);
        const now = clock();
        let result: unknown;
        if (op === 'note') result = await note(identity, body, now);
        else if (op === 'lookup') result = lookup(identity, body);
        else if (op === 'find_source') result = findSource(body);
        else if (op === 'read_discussion') result = readDiscussion(identity, body, now);
        else if (op === 'backfill_done') result = backfillDone(identity, body, now);
        else throw new WordbankError(404, 'not-found', `No wordbank operation ${op}`);
        endJson(res, 200, { ok: true, ...(result as Record<string, unknown>) });
        // eslint-disable-next-line no-catch-all/no-catch-all
      } catch (err) {
        if (err instanceof WordbankError) {
          endJson(res, err.status, { ok: false, error: err.message, code: err.code });
          return;
        }
        log.warn('Wordbank service request failed', { op, err });
        endJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
  };
}
