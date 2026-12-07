import http from 'node:http';

import type Database from 'better-sqlite3';

import { emailItemsForAgent } from '../email/http-service.js';
import { BRIEFING_LOOKBACK_DAYS, readFeedItemText, searchBriefings } from './briefing-lookup.js';
import { activeFeedPreferences } from './reading-feedback.js';
import { supplementFeedSource } from './source-supplement.js';
import { isValidIsoDate } from './date.js';
import { feedsHost, feedsPeerEnabled } from './host-context.js';
import {
  DEFAULT_PENDING_MAX_POST_AGE_DAYS,
  selectCurationRulesSectioned,
  selectEmitableBriefingItems,
  selectInPoolToday,
  selectPending,
  selectRecentBriefings,
  selectRecentFeedback,
  type FeedbackSource,
  type FeedFetcherHealth,
} from './queries.js';
import type { FeedFilterConfig } from './filter-config.js';
import { FEED_AGENT_GROUP_ID } from './caller.js';
import type { EntryReadGroups } from '../../shared/entry-reads.js';

export interface FeedHttpHandlerDeps {
  resolveBearerIdentity: (bearer: string) => { readonly agentGroupId: string } | null;
  curationRulesPath?: string;
  readCurationRulesSections?: () => Promise<{ manual: string; auto: string }>;
  loadFilterConfig?: () => FeedFilterConfig;
  loadFetcherHealth?: (date: string) => FeedFetcherHealth;
  entryReadGroups?: EntryReadGroups;
}

export const FEED_ENTRY_READ_PATHS: ReadonlySet<string> = new Set([
  '/feed/recent-briefings',
  '/feed/briefing-search',
  '/feed/item',
]);

const FEEDBACK_SOURCE_VALUES: ReadonlySet<FeedbackSource> = new Set(['alpha', 'gamma', 'delta']);

export function createFeedHttpHandler(db: Database.Database, deps: FeedHttpHandlerDeps): http.RequestListener {
  return (req, res) => {
    handle(req, res, db, deps).catch((err) => {
      try {
        endJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      } catch {}
    });
  };
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  db: Database.Database,
  deps: FeedHttpHandlerDeps,
): Promise<void> {
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  const identity = bearer ? deps.resolveBearerIdentity(bearer) : null;
  if (!identity) {
    endJson(res, 401, { error: 'unauthorized' });
    return;
  }
  if (!req.url) {
    endJson(res, 400, { error: 'missing url' });
    return;
  }
  if (identity.agentGroupId !== FEED_AGENT_GROUP_ID) {
    if (!deps.entryReadGroups?.().has(identity.agentGroupId)) {
      endJson(res, 403, { error: 'forbidden' });
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!FEED_ENTRY_READ_PATHS.has(url.pathname) || url.searchParams.get('supplement') === 'true') {
      endJson(res, 403, { error: 'entry groups may only read briefings and feed items' });
      return;
    }
  }

  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET') {
      endJson(res, 405, { error: 'method not allowed' });
      return;
    }

    switch (url.pathname) {
      case '/feed/pending': {
        const limit = clampedInt(url.searchParams.get('limit'), 50, 1, 200);
        const maxPostAgeDays = clampedInt(
          url.searchParams.get('max_post_age_days'),
          DEFAULT_PENDING_MAX_POST_AGE_DAYS,
          1,
          365,
        );
        endJson(res, 200, { items: selectPending(db, limit, { maxPostAgeDays }) });
        return;
      }

      case '/feed/score-history': {
        const topN = clampedInt(url.searchParams.get('top_n'), 10, 1, 50);
        const ranked = db
          .prepare(
            `
              WITH ranked AS (
                SELECT
                  i.id,
                  i.body,
                  s.score,
                  s.recommendation,
                  COALESCE(src.category, 'uncategorized') AS category,
                  ROW_NUMBER() OVER (
                    PARTITION BY COALESCE(src.category, 'uncategorized')
                    ORDER BY s.score DESC, s.scored_at DESC, s.id DESC
                  ) AS rn
                FROM feed_scores s
                JOIN feed_items i ON i.id = s.item_id
                JOIN feed_sources src ON src.id = i.source_id
                WHERE datetime(s.scored_at) >= datetime('now', '-7 days')
              )
              SELECT id, body, score, recommendation, category, rn
              FROM ranked
              WHERE rn <= ?
              ORDER BY rn ASC, score DESC
            `,
          )
          .all(topN) as Array<{
          id: number;
          body: string;
          score: number;
          recommendation: string | null;
          category: string;
          rn: number;
        }>;
        const items = ranked.slice(0, topN).map(({ rn: _rn, ...item }) => item);
        endJson(res, 200, { items });
        return;
      }

      case '/feed/pool-today': {
        const date = url.searchParams.get('date') ?? '';
        if (!isValidIsoDate(date)) {
          endJson(res, 400, { error: 'bad date' });
          return;
        }
        endJson(res, 200, { items: selectInPoolToday(db, date) });
        return;
      }

      case '/feed/recent-briefings': {
        const days = clampedInt(url.searchParams.get('days'), 7, 1, 30);
        endJson(res, 200, { briefings: selectRecentBriefings(db, days) });
        return;
      }

      case '/feed/briefing-search': {
        const days = clampedInt(url.searchParams.get('days'), BRIEFING_LOOKBACK_DAYS, 1, 90);
        const result = searchBriefings(db, url.searchParams.get('q') ?? '', days);
        if (!result) {
          endJson(res, 400, { error: 'q must be 1 to 100 characters with at least one non-space character' });
          return;
        }
        endJson(res, 200, result);
        return;
      }

      case '/feed/item': {
        const ids = parsePositiveIds(url.searchParams.get('id'));
        if (!ids || ids.length !== 1) {
          endJson(res, 400, { error: 'id must be one positive integer' });
          return;
        }
        let supplementError: string | undefined;
        if (url.searchParams.get('supplement') === 'true') {
          try {
            await supplementFeedSource(db, ids[0]);
          } catch (error) {
            supplementError = error instanceof Error ? error.message : String(error);
          }
        }
        const item = readFeedItemText(db, ids[0], clampedInt(url.searchParams.get('offset'), 0, 0, 10000000));
        if (!item) {
          endJson(res, 404, { error: 'feed item not found' });
          return;
        }
        endJson(res, 200, { item, supplement_error: supplementError });
        return;
      }

      case '/feed/curation-rules': {
        const sections = await loadCurationRulesSections(deps);
        endJson(res, 200, {
          manual: sections.manual,
          auto: sections.auto,
          preferences: activeFeedPreferences(db),
        });
        return;
      }

      case '/feed/email-items': {
        if (!feedsPeerEnabled('email')) {
          endJson(res, 404, { error: 'email extension disabled' });
          return;
        }
        const ids = parsePositiveIds(url.searchParams.get('ids'));
        if (!ids) {
          endJson(res, 400, { error: 'bad ids' });
          return;
        }
        endJson(res, 200, {
          items: emailItemsForAgent(db, ids, clampedInt(url.searchParams.get('offset'), 0, 0, 10000000)),
        });
        return;
      }

      case '/feed/feedback/recent': {
        if (!feedsPeerEnabled('feedback')) {
          endJson(res, 404, { error: 'feedback extension disabled' });
          return;
        }
        const days = clampedInt(url.searchParams.get('days'), 7, 1, 90);
        const sourceParam = url.searchParams.get('source');
        let source: FeedbackSource | undefined;
        if (sourceParam !== null) {
          if (!FEEDBACK_SOURCE_VALUES.has(sourceParam as FeedbackSource)) {
            endJson(res, 400, { error: 'source must be one of alpha|gamma|delta' });
            return;
          }
          source = sourceParam as FeedbackSource;
        }
        const evaluations = source
          ? []
          : db
              .prepare(
                "SELECT user_id,document_id,ordinal,reason,created_at FROM feed_article_evaluations WHERE revoked_at IS NULL AND datetime(created_at)>=datetime('now',?) ORDER BY created_at DESC",
              )
              .all(`-${days} days`);
        endJson(res, 200, { items: [...selectRecentFeedback(db, { days, source }), ...evaluations] });
        return;
      }

      case '/feed/emitable-briefing-items': {
        const date = url.searchParams.get('date') ?? '';
        if (!isValidIsoDate(date)) {
          endJson(res, 400, { error: 'date must be YYYY-MM-DD' });
          return;
        }
        if (!deps.loadFilterConfig || !deps.loadFetcherHealth) {
          endJson(res, 500, { error: 'feed http server missing config/health deps' });
          return;
        }
        const result = selectEmitableBriefingItems(db, date, deps.loadFilterConfig(), deps.loadFetcherHealth(date));
        endJson(res, 200, result);
        return;
      }

      default:
        endJson(res, 404, { error: 'not found' });
        return;
    }
  } catch (err) {
    endJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}

async function loadCurationRulesSections(deps: FeedHttpHandlerDeps): Promise<{ manual: string; auto: string }> {
  if (deps.readCurationRulesSections) {
    return deps.readCurationRulesSections();
  }
  const filePath = deps.curationRulesPath ?? feedsHost.get().install.curationRulesPath();
  return selectCurationRulesSectioned(filePath);
}

export function createFeedHttpServer(db: Database.Database, deps: FeedHttpHandlerDeps): http.Server {
  return http.createServer(createFeedHttpHandler(db, deps));
}

function clampedInt(raw: string | null, fallback: number, min: number, max: number): number {
  const parsed = raw === null ? NaN : Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(parsed)));
}

function parsePositiveIds(raw: string | null): number[] | null {
  if (!raw) return null;
  const parts = raw.split(',').map((part) => Number(part.trim()));
  if (parts.length === 0 || parts.length > 50 || !parts.every((id) => Number.isInteger(id) && id > 0)) {
    return null;
  }
  return Array.from(new Set(parts));
}

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
