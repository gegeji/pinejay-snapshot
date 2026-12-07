import type http from 'node:http';

import type { ContainerServiceIdentity } from '../../shared/contracts/host-service.js';
import { log } from '../../shared/log.js';
import { REVIEW_ATTRIBUTIONS, REVIEW_KINDS, type ReviewAttribution, type ReviewKind } from './review-ledger.js';
import {
  CANDIDATE_OUTCOMES,
  getReviewRun,
  readThreadIds,
  recordReviewRead,
  saveReviewJudgment,
  type CandidateOutcome,
  type ReviewCandidate,
  type ReviewReadTool,
  type ReviewRun,
} from './review-trail.js';
import { readRunBundle, splitBundle } from './run-state.js';
import { readRunSessionDigest, renderThreadMessage } from './session-digest.js';

export const REVIEW_SERVICE_PATH_PREFIX = '/hermes-review';
export const HERMES_AGENT_GROUP_ID = 'hermes_agent';

export const SECTION_LINE_LIMIT = 600;
export const READ_CHAR_LIMIT = 60_000;
export const THREAD_MESSAGE_LIMIT = 60;
const MAX_CANDIDATES = 30;
const MAX_CANDIDATE_THREADS = 20;
const RUN_ID = /^\d{8}-\d{6}$/;
const PATTERN_KEY = /^[a-z0-9][a-z0-9-]{2,79}$/;

export interface ReviewServiceDeps {
  readonly resolveBearerIdentity: (bearer: string) => ContainerServiceIdentity | null;
  readonly stateDir: string;
  readonly legacyGroupDir?: string;
  readonly now: () => Date;
}

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

const fail = (status: number, error: string): Reply => ({ status, body: { ok: false, error } });

function openRun(identity: ContainerServiceIdentity, runId: unknown): ReviewRun | Reply {
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) {
    return fail(400, 'run_id is required: the run id given in the task prompt');
  }
  const run = getReviewRun(runId);
  if (!run) return fail(404, `no review run ${runId}`);
  if (run.sessionId !== null && run.sessionId !== identity.sessionId) {
    return fail(403, `run ${runId} belongs to another session`);
  }
  if (run.settledAt !== null || (run.status !== 'running' && run.status !== 'submitted')) {
    return fail(409, `run ${runId} is closed`);
  }
  return run;
}

function isReply(value: ReviewRun | Reply): value is Reply {
  return 'status' in value && 'body' in value && typeof (value as Reply).status === 'number';
}

function optionalInt(value: unknown, name: string): number | undefined | { error: string } {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  return { error: `${name} must be a non-negative integer` };
}

function logged(
  deps: ReviewServiceDeps,
  run: ReviewRun,
  tool: ReviewReadTool,
  params: Record<string, unknown>,
  outcome:
    | { text: string; rows: number; truncated: boolean; target: string | null; threadId: string | null }
    | { error: string; target: string | null; threadId: string | null },
): Reply {
  const error = 'error' in outcome ? outcome.error : null;
  try {
    recordReviewRead({
      runId: run.runId,
      at: deps.now().toISOString(),
      tool,
      params,
      target: outcome.target,
      threadId: outcome.threadId,
      rows: 'error' in outcome ? 0 : outcome.rows,
      truncated: 'error' in outcome ? false : outcome.truncated,
      error,
    });
  } catch (err) {
    log.warn('hermes review read could not be logged; read refused', { runId: run.runId, tool, err });
    return fail(500, 'the Host could not log this read; try again');
  }
  if ('error' in outcome) return fail(400, outcome.error);
  return { status: 200, body: { ok: true, text: outcome.text, rows: outcome.rows, truncated: outcome.truncated } };
}

function capText(lines: string[]): { lines: string[]; cut: boolean } {
  let size = 0;
  for (let i = 0; i < lines.length; i += 1) {
    size += lines[i].length + 1;
    if (size > READ_CHAR_LIMIT) return { lines: lines.slice(0, Math.max(1, i)), cut: true };
  }
  return { lines, cut: false };
}

export function bundleSection(deps: ReviewServiceDeps, identity: ContainerServiceIdentity, body: unknown): Reply {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const run = openRun(identity, input.run_id);
  if (isReply(run)) return run;
  const section = typeof input.section === 'string' && input.section.trim() !== '' ? input.section.trim() : null;
  const offset = optionalInt(input.offset, 'offset');
  const params = { section, offset: typeof offset === 'number' ? offset : 0 };
  const tool = 'review_bundle_section';
  if (typeof offset === 'object')
    return logged(deps, run, tool, params, { ...offset, target: section, threadId: null });

  const markdown = readRunBundle(deps.stateDir, run.runId, deps.legacyGroupDir);
  if (markdown === null) {
    return logged(deps, run, tool, params, {
      error: `no evidence bundle for run ${run.runId}`,
      target: section,
      threadId: null,
    });
  }
  const split = splitBundle(markdown);
  if (section === null) {
    const lines = [
      ...split.preamble,
      '',
      'Sections (call review_bundle_section with one of these names):',
      ...split.sections.map((s) => `- ${s.name} (${s.lines.length} lines)`),
    ];
    return logged(deps, run, tool, params, {
      text: lines.join('\n'),
      rows: split.sections.length,
      truncated: false,
      target: null,
      threadId: null,
    });
  }
  const wanted = section.replace(/^##\s*/, '').toLowerCase();
  const found = split.sections.find((s) => s.name.toLowerCase() === wanted);
  if (!found) {
    return logged(deps, run, tool, params, {
      error: `no section "${section}"; sections are: ${split.sections.map((s) => s.name).join(' | ')}`,
      target: section,
      threadId: null,
    });
  }
  const start = params.offset;
  const page = found.lines.slice(start, start + SECTION_LINE_LIMIT);
  const capped = capText(page);
  const end = start + capped.lines.length;
  const truncated = end < found.lines.length;
  const text = [`## ${found.name}`, '', ...capped.lines];
  if (truncated) {
    text.push('', `[cut short: lines ${start + 1}–${end} of ${found.lines.length}; call again with offset ${end}]`);
  }
  return logged(deps, run, tool, params, {
    text: text.join('\n'),
    rows: capped.lines.length,
    truncated,
    target: found.name,
    threadId: null,
  });
}

export function threadMessages(deps: ReviewServiceDeps, identity: ContainerServiceIdentity, body: unknown): Reply {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const run = openRun(identity, input.run_id);
  if (isReply(run)) return run;
  const tool = 'review_thread_messages';
  const threadId = typeof input.thread_id === 'string' && input.thread_id.trim() !== '' ? input.thread_id.trim() : null;
  const from = optionalInt(input.from_index, 'from_index');
  const to = optionalInt(input.to_index, 'to_index');
  const params = {
    thread_id: threadId,
    from_index: typeof from === 'number' ? from : null,
    to_index: typeof to === 'number' ? to : null,
  };
  if (threadId === null) {
    return logged(deps, run, tool, params, { error: 'thread_id is required', target: null, threadId: null });
  }
  for (const bad of [from, to]) {
    if (typeof bad === 'object') return logged(deps, run, tool, params, { ...bad, target: null, threadId });
  }
  const digest = readRunSessionDigest(deps.stateDir, run.runId);
  if ('missing' in digest) {
    return logged(deps, run, tool, params, { error: digest.missing, target: null, threadId });
  }
  const thread = digest.threads.find((t) => t.id === threadId);
  if (!thread) {
    return logged(deps, run, tool, params, {
      error: `no thread ${threadId} in this run's session digest`,
      target: null,
      threadId,
    });
  }
  const target = `${thread.source} · ${thread.title || thread.id}`;
  const lo = params.from_index ?? Number.NEGATIVE_INFINITY;
  const hi = params.to_index ?? Number.POSITIVE_INFINITY;
  const inRange = thread.messages.filter((m) => m.index >= lo && m.index <= hi);
  const page = inRange.slice(0, THREAD_MESSAGE_LIMIT);
  const capped = capText(page.map((m) => renderThreadMessage(thread.id, m)));
  const shown = page.slice(0, capped.lines.length);
  const truncated = shown.length < inRange.length;
  const text = [
    `### ${thread.title || '(untitled)'}`,
    `- thread: \`${thread.id}\` (${thread.source}), ${thread.firstAt.slice(0, 10)} to ${thread.lastAt.slice(0, 10)}, ${thread.messageCount} messages in window`,
    ...capped.lines,
  ];
  const last = thread.messages[thread.messages.length - 1];
  if (thread.lastReply && !truncated && (last === undefined || shown.includes(last))) {
    text.push(`- stopped at: ${thread.lastReply}`);
  }
  if (truncated) {
    const next = inRange[shown.length].index;
    text.push(`[cut short: ${shown.length} of ${inRange.length} messages; call again with from_index ${next}]`);
  }
  return logged(deps, run, tool, params, { text: text.join('\n'), rows: shown.length, truncated, target, threadId });
}

export function parseRunSubmission(
  input: Record<string, unknown>,
  read: ReadonlySet<string>,
): { candidates: ReviewCandidate[]; conclusion: string } | { errors: string[] } {
  const errors: string[] = [];
  const conclusion = typeof input.conclusion === 'string' ? input.conclusion.trim() : '';
  if (conclusion === '' || conclusion.length > 200 || /[\r\n]/.test(conclusion)) {
    errors.push('conclusion must be one line of at most 200 characters');
  }
  const raw = input.candidates;
  if (!Array.isArray(raw)) return { errors: [...errors, 'candidates must be an array (empty when there were none)'] };
  if (raw.length > MAX_CANDIDATES) errors.push(`at most ${MAX_CANDIDATES} candidates`);
  const candidates: ReviewCandidate[] = [];
  raw.slice(0, MAX_CANDIDATES).forEach((value, i) => {
    const where = `candidate ${i + 1}`;
    if (!value || typeof value !== 'object') {
      errors.push(`${where} is not an object`);
      return;
    }
    const c = value as Record<string, unknown>;
    if (!REVIEW_KINDS.includes(c.category as ReviewKind)) {
      errors.push(`${where}: unknown category ${String(c.category)}`);
      return;
    }
    const patternKey = typeof c.pattern_key === 'string' ? c.pattern_key : '';
    if (!PATTERN_KEY.test(patternKey)) errors.push(`${where}: pattern_key must be lowercase words joined by hyphens`);
    const title = typeof c.title === 'string' ? c.title.trim() : '';
    if (title === '' || title.length > 80) errors.push(`${where}: title is required, at most 80 characters`);
    if (!CANDIDATE_OUTCOMES.includes(c.outcome as CandidateOutcome)) {
      errors.push(`${where}: outcome must be one of ${CANDIDATE_OUTCOMES.join(', ')}`);
    }
    const outcome = c.outcome as CandidateOutcome;
    const reason = typeof c.reason === 'string' && c.reason.trim() !== '' ? c.reason.trim() : null;
    if (reason !== null && reason.length > 300) errors.push(`${where}: reason is at most 300 characters`);
    if (outcome !== 'submitted' && reason === null) errors.push(`${where}: a candidate not submitted needs a reason`);
    const threads = c.threads === undefined ? [] : c.threads;
    if (!Array.isArray(threads) || threads.some((t) => typeof t !== 'string' || t.trim() === '')) {
      errors.push(`${where}: threads must be an array of thread ids`);
      return;
    }
    const ids = [...new Set((threads as string[]).map((t) => t.trim()))];
    if (ids.length > MAX_CANDIDATE_THREADS) errors.push(`${where}: at most ${MAX_CANDIDATE_THREADS} threads`);
    const unread = ids.filter((id) => !read.has(id));
    if (unread.length > 0) {
      errors.push(`${where}: cites threads not read with review_thread_messages: ${unread.join(', ')}`);
    }
    const attribution =
      c.category === 'antipattern' && REVIEW_ATTRIBUTIONS.includes(c.attribution as ReviewAttribution)
        ? (c.attribution as ReviewAttribution)
        : null;
    candidates.push({
      category: c.category as ReviewKind,
      attribution,
      patternKey,
      title,
      threads: ids,
      outcome,
      reason,
    });
  });
  return errors.length > 0 ? { errors } : { candidates, conclusion };
}

export function submitRun(deps: ReviewServiceDeps, identity: ContainerServiceIdentity, body: unknown): Reply {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const run = openRun(identity, input.run_id);
  if (isReply(run)) return run;
  if (run.status !== 'running') return fail(409, `run ${run.runId} already has its run record`);
  const parsed = parseRunSubmission(input, readThreadIds(run.runId));
  if ('errors' in parsed) {
    log.info('hermes review run record refused', { runId: run.runId, errors: parsed.errors });
    return { status: 400, body: { ok: false, error: 'run record refused', issues: parsed.errors } };
  }
  if (!saveReviewJudgment(run.runId, { candidates: parsed.candidates }, parsed.conclusion, deps.now().toISOString())) {
    return fail(409, `run ${run.runId} is closed`);
  }
  return { status: 200, body: { ok: true, candidates: parsed.candidates.length } };
}

function endJson(res: http.ServerResponse, reply: Reply): void {
  res.writeHead(reply.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(reply.body));
}

function bearer(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return null;
  return /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() || null;
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > 256 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const ROUTES: Record<string, typeof bundleSection> = {
  [`${REVIEW_SERVICE_PATH_PREFIX}/bundle-section`]: bundleSection,
  [`${REVIEW_SERVICE_PATH_PREFIX}/thread-messages`]: threadMessages,
  [`${REVIEW_SERVICE_PATH_PREFIX}/submit-run`]: submitRun,
};

export function createReviewServiceHandler(deps: ReviewServiceDeps): http.RequestListener {
  return (req, res) => {
    const token = bearer(req);
    const identity = token ? deps.resolveBearerIdentity(token) : null;
    if (!identity) return endJson(res, fail(401, 'unauthorized'));
    if (identity.agentGroupId !== HERMES_AGENT_GROUP_ID) return endJson(res, fail(403, 'only hermes_agent'));
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const route = ROUTES[pathname];
    if (!route) return endJson(res, fail(404, 'not found'));
    if (req.method !== 'POST') return endJson(res, fail(405, 'method not allowed'));
    readBody(req).then(
      (body) => {
        try {
          endJson(res, route(deps, identity, body));
        } catch (err) {
          log.warn('hermes review service request failed', { pathname, err });
          if (!res.headersSent) endJson(res, fail(500, 'the Host could not answer this request'));
        }
      },
      () => {
        if (!res.headersSent) endJson(res, fail(400, 'invalid request body'));
      },
    );
  };
}
