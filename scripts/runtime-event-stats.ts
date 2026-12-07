#!/usr/bin/env tsx
/**
 * Reproducible, read-only runtime event counts. The window is [end - days, end)
 * in UTC. Example baseline: --end 2026-09-23T12:20:00Z --days 14.
 *
 * Historical events do not have a common failure-class field. Only an explicit
 * class or a known provider classification is translated; all others stay
 * unclassified, including misleading legacy error codes.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type BetterSqlite3 from 'better-sqlite3';

import { FAILURE_CLASSES, type FailureClass } from '../src/shared/contracts/shared/failure.js';

const requireFromCheckout = createRequire(resolve('package.json'));
const Database = requireFromCheckout('better-sqlite3') as typeof BetterSqlite3;

type Severity = 'info' | 'warn' | 'error' | 'critical';
type Classified = FailureClass | 'unclassified';
type Basis = 'explicit' | 'legacy-provider' | 'none';

interface EventRow {
  kind: string;
  severity: Severity;
  causation_id: string | null;
  detail_json: string;
}

export interface StatsOptions {
  db: string;
  end: string;
  days: number;
  severities: Severity[];
}

function detailObject(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function classifyFailure(detail: Record<string, unknown> | null): { value: Classified; basis: Basis } {
  if (detail && FAILURE_CLASSES.some((value) => value === detail.failureClass)) {
    return { value: detail.failureClass as FailureClass, basis: 'explicit' };
  }
  if (detail?.kind === 'agent.sdk-error' || detail?.kind === 'agent.review-fork-failed') {
    switch (detail.classification) {
      case 'quota':
        return { value: 'upstream-quota', basis: 'legacy-provider' };
      case 'network':
      case 'rate-limit':
      case 'capacity':
        return { value: 'upstream-transient', basis: 'legacy-provider' };
      case 'auth':
        return { value: 'config', basis: 'legacy-provider' };
    }
  }
  return { value: 'unclassified', basis: 'none' };
}

export function componentFor(kind: string, detail: Record<string, unknown> | null): string {
  if (typeof detail?.component === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(detail.component)) {
    return detail.component;
  }
  if (kind === 'agent.mcp-tool-error' && typeof detail?.tool === 'string') {
    const tool = detail.tool;
    if (tool.startsWith('chronicle_')) return 'chronicle';
  }
  return kind.split('.')[0] || 'unknown';
}

function count(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function sortedCounts(map: Map<string, number>): Array<{ key: string; count: number }> {
  return [...map]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

function parseEnd(end: string): Date {
  const date = new Date(end);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(end) || Number.isNaN(date.getTime())) {
    throw new Error('--end must be an ISO UTC timestamp, for example 2026-09-23T12:20:00Z');
  }
  return date;
}

export function summarizeEvents(db: BetterSqlite3.Database, options: Omit<StatsOptions, 'db'>) {
  const end = parseEnd(options.end);
  if (!Number.isInteger(options.days) || options.days < 1 || options.days > 365) {
    throw new Error('--days must be an integer from 1 to 365');
  }
  if (!options.severities.length) throw new Error('at least one severity is required');
  const start = new Date(end.getTime() - options.days * 86_400_000).toISOString();
  const endIso = end.toISOString();
  const placeholders = options.severities.map(() => '?').join(',');
  const query = db.prepare(`SELECT kind, severity, causation_id, detail_json FROM runtime_events
    WHERE occurred_at >= ? AND occurred_at < ? AND severity IN (${placeholders})`);

  const byKind = new Map<string, number>();
  const byFailureClass = new Map<string, number>();
  const byComponent = new Map<string, number>();
  const byClassificationBasis = new Map<string, number>();
  const byKindClassComponent = new Map<string, number>();
  let total = 0;
  let withCausationId = 0;
  let malformedDetail = 0;

  for (const row of query.iterate(start, endIso, ...options.severities) as Iterable<EventRow>) {
    const detail = detailObject(row.detail_json);
    if (!detail) malformedDetail++;
    const failure = classifyFailure(detail);
    const component = componentFor(row.kind, detail);
    total++;
    if (row.causation_id) withCausationId++;
    count(byKind, row.kind);
    count(byFailureClass, failure.value);
    count(byComponent, component);
    count(byClassificationBasis, failure.basis);
    count(byKindClassComponent, JSON.stringify([row.kind, failure.value, component]));
  }

  return {
    window: { start, end: endIso, days: options.days, severities: options.severities },
    total,
    withCausationId,
    malformedDetail,
    byKind: sortedCounts(byKind),
    byFailureClass: sortedCounts(byFailureClass),
    byComponent: sortedCounts(byComponent),
    byClassificationBasis: sortedCounts(byClassificationBasis),
    byKindClassComponent: sortedCounts(byKindClassComponent).map(({ key, count: n }) => {
      const [kind, failureClass, component] = JSON.parse(key) as [string, Classified, string];
      return { kind, failureClass, component, count: n };
    }),
  };
}

function optionsFromArgs(args: string[]): StatsOptions {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    if (!flag?.startsWith('--') || !args[i + 1] || values.has(flag)) throw new Error(`invalid argument: ${flag}`);
    values.set(flag, args[i + 1]);
  }
  for (const flag of values.keys()) {
    if (!['--db', '--end', '--days', '--severities'].includes(flag)) throw new Error(`unknown argument: ${flag}`);
  }
  const db = values.get('--db');
  const end = values.get('--end');
  const days = values.get('--days');
  if (!db || !end || !days) {
    throw new Error(
      'usage: runtime-event-stats.ts --db PATH --end ISO_UTC --days N [--severities warn,error,critical]',
    );
  }
  const severities = (values.get('--severities') ?? 'warn,error,critical').split(',') as Severity[];
  if (severities.some((value) => !['info', 'warn', 'error', 'critical'].includes(value))) {
    throw new Error('invalid severity');
  }
  return { db, end, days: Number(days), severities };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = optionsFromArgs(process.argv.slice(2));
    const db = new Database(options.db, { readonly: true, fileMustExist: true });
    try {
      db.pragma('query_only = ON');
      console.log(JSON.stringify(summarizeEvents(db, options), null, 2));
    } finally {
      db.close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
