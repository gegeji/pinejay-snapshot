import type http from 'node:http';

import type { BoardRoute } from '../../shared/contracts/host-service.js';
import { countReviewItemsByRun, listReviewItemsForRun, type ReviewItem } from './review-ledger.js';
import { SESSION_THRESHOLDS } from './review-publish.js';
import {
  CANDIDATE_OUTCOMES,
  getReviewRun,
  listReviewReads,
  listReviewRuns,
  summarizeReviewReads,
  type CandidateOutcome,
  type ReviewRun,
} from './review-trail.js';

export const REVIEW_RUNS_BOARD_PREFIX = '/api/runtime-board/hermes/review-runs';
const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;

export type ReviewRunDisplayStatus = 'pushed' | 'silent' | 'incomplete' | 'prepare_failed' | 'running';

export interface ReviewRunSummaryView {
  readonly runId: string;
  readonly startedAt: string;
  readonly status: ReviewRunDisplayStatus;
  readonly legacy: boolean;
  readonly sessionThreads: number | null;
  readonly threadsRead: number | null;
  readonly reads: number | null;
  readonly candidates: number | null;
  readonly submitted: number;
  readonly pushed: number;
  readonly answered: number;
  readonly rejected: number;
  readonly candidateOutcomes: Readonly<Record<CandidateOutcome, number>> | null;
  readonly conclusion: string | null;
  readonly incompleteReason: string | null;
}

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function displayStatus(run: ReviewRun, pushed: number): ReviewRunDisplayStatus {
  if (run.status === 'prepare_failed') return 'prepare_failed';
  if (run.status === 'incomplete') return 'incomplete';
  if (run.status === 'running') return 'running';
  return pushed > 0 ? 'pushed' : 'silent';
}

function outcomeCounts(
  candidates: readonly { readonly outcome: CandidateOutcome }[],
): Record<CandidateOutcome, number> {
  const counts = Object.fromEntries(CANDIDATE_OUTCOMES.map((outcome) => [outcome, 0])) as Record<
    CandidateOutcome,
    number
  >;
  for (const candidate of candidates) counts[candidate.outcome] += 1;
  return counts;
}

function summaries(runs: readonly ReviewRun[]): ReviewRunSummaryView[] {
  const ids = runs.map((run) => run.runId);
  const items = countReviewItemsByRun(ids);
  const reads = summarizeReviewReads(ids);
  return runs.map((run) => {
    const counts = items.get(run.runId) ?? { submitted: 0, pushed: 0, answered: 0, rejected: 0 };
    const read = reads.get(run.runId);
    const legacy = run.status === 'legacy';
    return {
      runId: run.runId,
      startedAt: run.startedAt,
      status: displayStatus(run, counts.pushed),
      legacy,
      sessionThreads: run.input?.counts.session_threads ?? null,
      threadsRead: legacy || run.status === 'prepare_failed' ? null : (read?.threads ?? 0),
      reads: legacy || run.status === 'prepare_failed' ? null : (read?.reads ?? 0),
      candidates: run.judgment ? run.judgment.candidates.length : null,
      ...counts,
      candidateOutcomes: run.judgment ? outcomeCounts(run.judgment.candidates) : null,
      conclusion: run.conclusion,
      incompleteReason: run.incompleteReason,
    };
  });
}

function evidenceView(run: ReviewRun, item: ReviewItem) {
  const threads = new Map((run.input?.threads ?? []).map((t) => [t.threadId, t]));
  return item.evidence.map((e) => {
    const thread = e.threadId ? threads.get(e.threadId) : undefined;
    const label = e.label ? /^(.*?)《(.*)》$/.exec(e.label) : null;
    return {
      threadId: e.threadId ?? null,
      index: e.index ?? null,
      at: e.at ?? null,
      quote: e.quote,
      source: thread?.source ?? label?.[1] ?? null,
      title: thread?.title ?? label?.[2] ?? null,
    };
  });
}

function detail(run: ReviewRun) {
  const [summary] = summaries([run]);
  const items = listReviewItemsForRun(run.runId);
  const reads = listReviewReads(run.runId);
  const times = [run.startedAt, run.submittedAt, ...reads.map((r) => r.at), ...items.map((i) => i.createdAt)].filter(
    (t): t is string => typeof t === 'string',
  );
  return {
    run: {
      ...summary,
      dueAt: run.dueAt,
      submittedAt: run.submittedAt,
      settledAt: run.settledAt,
      input: run.input,
      bundleSha256: run.bundleSha256,
      digestSha256: run.digestSha256,
      judgment: run.judgment,
      endedAt: times.reduce((latest, t) => (t > latest ? t : latest), run.startedAt),
    },
    items: items.map((item) => ({
      id: item.id,
      kind: item.kind,
      attribution: item.attribution,
      patternKey: item.patternKey,
      title: item.title,
      body: item.body,
      suggestion: item.suggestion,
      status: item.status,
      reason: item.reason,
      regression: item.regression,
      createdAt: item.createdAt,
      decidedAt: item.decidedAt,
      evidence: evidenceView(run, item),
      threshold: SESSION_THRESHOLDS[item.kind] ?? null,
    })),
    reads: reads.map((read) => ({
      at: read.at,
      tool: read.tool,
      params: read.params,
      target: read.target,
      threadId: read.threadId,
      rows: read.rows,
      truncated: read.truncated,
      error: read.error,
    })),
  };
}

export function createReviewRunsBoardRoute(deps: { now?: () => Date } = {}): BoardRoute {
  return {
    name: 'hermes-review-runs',
    pathPrefix: REVIEW_RUNS_BOARD_PREFIX,
    endpoints: [
      {
        method: 'GET',
        path: '/api/runtime-board/hermes/review-runs',
        access: 'read',
        purpose: 'Hermes review runs with their counts and outcome per candidate.',
        request: 'days (1-365, default 30)',
        response: '{days, summary, runs: ReviewRunSummaryView[]} (extensions/hermes/review-runs-board.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/hermes/review-runs/:runId',
        access: 'read',
        purpose: 'One review run: input, judgment, ledger items and reads.',
        response: '{run, items, reads} (extensions/hermes/review-runs-board.ts)',
        example: '/api/runtime-board/hermes/review-runs/20261101-090000',
      },
    ],
    async handle(method, pathname, req, res) {
      if (pathname !== REVIEW_RUNS_BOARD_PREFIX && !pathname.startsWith(`${REVIEW_RUNS_BOARD_PREFIX}/`)) return false;
      if (method !== 'GET') {
        endJson(res, 405, { error: 'method-not-allowed' });
        return true;
      }
      if (pathname === REVIEW_RUNS_BOARD_PREFIX) {
        const url = new URL(req.url ?? pathname, 'http://board.invalid');
        const raw = url.searchParams.get('days');
        const days = raw === null || raw === '' ? DEFAULT_DAYS : Number(raw);
        if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
          endJson(res, 400, { error: 'invalid-days' });
          return true;
        }
        const now = (deps.now ?? (() => new Date()))();
        const runs = summaries(listReviewRuns(new Date(now.getTime() - days * 86400_000).toISOString(), 500));
        endJson(res, 200, {
          days,
          summary: {
            runs: runs.length,
            pushed: runs.reduce((n, r) => n + r.pushed, 0),
            answered: runs.reduce((n, r) => n + r.answered, 0),
            incomplete: runs.filter((r) => r.status === 'incomplete' || r.status === 'prepare_failed').length,
          },
          runs,
        });
        return true;
      }
      const runId = decodeURIComponent(pathname.slice(REVIEW_RUNS_BOARD_PREFIX.length + 1));
      const run = /^\d{8}-\d{6}$/.test(runId) ? getReviewRun(runId) : null;
      if (!run) {
        endJson(res, 404, { error: 'not-found' });
        return true;
      }
      endJson(res, 200, detail(run));
      return true;
    },
  };
}
