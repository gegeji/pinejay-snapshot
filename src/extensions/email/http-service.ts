import type http from 'node:http';
import type Database from 'better-sqlite3';
import { selectEmailsByIds } from './queries.js';
import { analyzeEmailDigestHints } from './digest-preprocess.js';
import { describeEvidenceIssue, emailReadableSource } from './evidence.js';
import { checkEmitEmailDigest, EMAIL_DIGEST_AGENT_GROUP_ID } from './delivery-handler.js';
import { EmailDigestAlreadyDisposedError, EmailDigestValidationError } from './structured-digest.js';
import {
  entryEmailScreen,
  parseEmailMessage,
  parseEmailSearch,
  readEmailForEntry,
  searchEmails,
  searchResultForEntry,
} from './agent-reads.js';
import { EMAIL_GATE_BODY_CHARS } from './gate.js';
import { readGateRecords } from './gate-store.js';
import type { EmailGateAccess } from './gate-runner.js';
import type { EntryReadGroups } from '../../shared/entry-reads.js';
import { log } from '../../shared/log.js';
const BODY_WINDOW = 12000;
const MAX_CHECK_BYTES = 4_000_000;
export function emailItemsForAgent(db: Database.Database, ids: number[], offset = 0): Record<string, unknown>[] {
  const records = readGateRecords(db, ids);
  return selectEmailsByIds(db, ids).map((item) => {
    const screen = entryEmailScreen(records.get(item.id));
    if (screen !== 'normal')
      return {
        id: item.id,
        account: item.account,
        account_label: item.account_label,
        from_name: item.from_name,
        from_email: item.from_email,
        received_at: item.received_at,
        disposition: item.disposition,
        screen,
        body_withheld: true,
        body: '',
        next_offset: null,
        body_complete: true,
      };
    const { subject, body } = emailReadableSource(item);
    const screened = body.slice(0, EMAIL_GATE_BODY_CHARS);
    return {
      ...item,
      subject,
      body: screened.slice(offset, offset + BODY_WINDOW),
      next_offset: screened.length > offset + BODY_WINDOW ? offset + BODY_WINDOW : null,
      body_complete: screened.length <= offset + BODY_WINDOW,
      ...(body.length > EMAIL_GATE_BODY_CHARS ? { rest_unscreened: true } : {}),
      screen,
      digest_hints: analyzeEmailDigestHints({ ...item, body: screened }),
    };
  });
}
export function checkEmailDigestForAgent(
  db: Database.Database,
  payload: unknown,
): { ok: true } | { ok: false; error: string; issues: string[]; alreadyDisposed?: true } {
  try {
    const { issues } = checkEmitEmailDigest(db, payload);
    if (!issues.length) return { ok: true };
    return {
      ok: false,
      error: 'Some evidence quotes are not in the saved source',
      issues: issues.map(describeEvidenceIssue),
    };
  } catch (error) {
    if (error instanceof EmailDigestAlreadyDisposedError)
      return { ok: false, error: error.message, issues: [], alreadyDisposed: true };
    if (error instanceof EmailDigestValidationError) return { ok: false, error: error.message, issues: [] };
    throw error;
  }
}
function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_CHECK_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}
function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
export interface EmailHttpOptions {
  entryReadGroups?: EntryReadGroups;
  timezone?: () => string;
  gate?: EmailGateAccess;
}

export const ENTRY_GATE_WAIT_MS = 40_000;

function omitSubject<T extends { subject?: string }>(value: T): Omit<T, 'subject'> {
  const { subject: _subject, ...rest } = value;
  return rest;
}

export const EMAIL_SEARCH_PATH = '/email/search';
export const EMAIL_MESSAGE_PATH = '/email/message';

async function handleEntryReadRoute(
  db: Database.Database,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  timezone: string,
  gate: EmailGateAccess | undefined,
  bodies: boolean,
  hideWithheldSubject: boolean,
): Promise<boolean> {
  if (url.pathname !== EMAIL_SEARCH_PATH && url.pathname !== EMAIL_MESSAGE_PATH) return false;
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'method not allowed' });
    return true;
  }
  if (url.pathname === EMAIL_SEARCH_PATH) {
    const input = parseEmailSearch(url.searchParams, timezone);
    if (typeof input === 'string') {
      sendJson(res, 400, { error: input });
      return true;
    }
    const result = searchEmails(db, input);
    const ids = result.items.map((item) => item.id);
    await gate?.ensureJudged(ids, ENTRY_GATE_WAIT_MS);
    const screened = searchResultForEntry(result, gate?.records(ids) ?? new Map(), bodies);
    sendJson(
      res,
      200,
      hideWithheldSubject
        ? { ...screened, items: screened.items.map((hit) => (hit.screen === 'normal' ? hit : omitSubject(hit))) }
        : screened,
    );
    return true;
  }
  const input = parseEmailMessage(url.searchParams);
  if (typeof input === 'string') {
    sendJson(res, 400, { error: input });
    return true;
  }
  if (!db.prepare('SELECT 1 FROM email_items WHERE id = ?').get(input.id)) {
    sendJson(res, 404, { error: 'email not found' });
    return true;
  }
  await gate?.ensureJudged([input.id], ENTRY_GATE_WAIT_MS);
  const message = readEmailForEntry(db, input.id, input.offset, gate?.records([input.id]).get(input.id), bodies);
  if (message)
    sendJson(
      res,
      200,
      hideWithheldSubject && message.screen !== 'normal' ? { ...message, email: omitSubject(message.email) } : message,
    );
  else sendJson(res, 404, { error: 'email not found' });
  return true;
}

export function createEmailHttpHandler(
  db: Database.Database,
  resolveBearerIdentity: (bearer: string) => { readonly agentGroupId: string } | null,
  options: EmailHttpOptions = {},
): http.RequestListener {
  return (req, res) => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const identity = bearer ? resolveBearerIdentity(bearer) : null;
    if (!identity) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const timezone = options.timezone?.() ?? 'UTC';
    const digestGroup = identity.agentGroupId === EMAIL_DIGEST_AGENT_GROUP_ID;
    if (!digestGroup && !options.entryReadGroups?.().has(identity.agentGroupId)) {
      sendJson(res, 403, { error: 'forbidden' });
      return;
    }
    if (!digestGroup || url.pathname === EMAIL_SEARCH_PATH || url.pathname === EMAIL_MESSAGE_PATH) {
      const bodies = digestGroup || (options.gate?.bodiesEnabled() ?? false);
      handleEntryReadRoute(db, req, res, url, timezone, options.gate, bodies, digestGroup)
        .then((handled) => {
          if (!handled) sendJson(res, 403, { error: 'entry groups may only search and read email' });
        })
        .catch((error: unknown) => {
          log.warn('Email entry read failed', { err: error });
          if (!res.headersSent) sendJson(res, 500, { error: 'email read failed' });
        });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/email/digest/check') {
      readJson(req)
        .then((payload) => sendJson(res, 200, checkEmailDigestForAgent(db, payload)))
        .catch((error: unknown) =>
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }),
        );
      return;
    }
    const ids = (url.searchParams.get('ids') ?? '').split(',').map(Number);
    if (
      req.method !== 'GET' ||
      url.pathname !== '/email/items' ||
      !ids.length ||
      ids.some((id) => !Number.isSafeInteger(id) || id < 1)
    ) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: 'Expected email item IDs' }));
      return;
    }
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      res.writeHead(400);
      res.end();
      return;
    }
    sendJson(res, 200, { items: emailItemsForAgent(db, ids, offset) });
  };
}
