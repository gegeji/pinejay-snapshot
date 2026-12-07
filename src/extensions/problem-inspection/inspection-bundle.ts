import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { INSPECTION_FORMAT, type InspectionBasis } from '../../shared/contracts/issue-inspection.js';
import type { RuntimeEventRow } from '../../shared/db/runtime-events.js';
import type { EventView, IssueGroupView } from '../../core/runtime-board/types-v2.js';
import { rowToEventView } from '../../core/runtime-board/query-events.js';
import { readSessionLogs } from '../../core/runtime-board/session-logs.js';
import { matchingComponents, parseOwnership } from '../../shared/observability/ownership.js';
import type { InspectionSource } from './inspection-source.js';

export interface RelatedInspectionWork {
  id: string;
  title: string;
  module: string;
  description: string;
  status: string;
}
export interface RelatedInspectionIssue {
  issueKey: string;
  title: string;
  occurrenceCount: number;
  occurrences: EventView[];
}
export interface InspectionBundle {
  issue: IssueGroupView;
  basis: InspectionBasis;
  occurrences: EventView[];
  chain: EventView[];
  contextualEvents: EventView[];
  logs: Array<{ id: string; text: string }>;
  limitations: string[];
  eventRevisions: string[];
  candidates: Array<{ id: string; spec: string; files: string[] }>;
  relatedWork: RelatedInspectionWork[];
  relatedIssues: RelatedInspectionIssue[];
  evidence: string[];
  components: string[];
}

const MERGE_WINDOW = 2 * 3600000;
function instant(value: string): number {
  return Date.parse(value.replace(' ', 'T') + (/Z|[+-]\d\d:\d\d$/.test(value) ? '' : 'Z'));
}
function componentsOf(issue: IssueGroupView): Set<string> {
  const ids = new Set<string>();
  if (issue.owner) ids.add(issue.owner);
  for (const e of issue.occurrences) if (typeof e.detail.componentId === 'string') ids.add(e.detail.componentId);
  return ids;
}
function relatedIssuesOf(issue: IssueGroupView, occurrences: EventView[], firing: IssueGroupView[]) {
  const own = componentsOf(issue);
  const times = occurrences.map((e) => instant(e.occurredAt));
  return firing
    .filter((other) => other.issueKey !== issue.issueKey && [...componentsOf(other)].some((c) => own.has(c)))
    .map((other) => {
      const near = other.occurrences
        .filter((e) => times.some((t) => Math.abs(instant(e.occurredAt) - t) <= MERGE_WINDOW))
        .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
        .slice(0, 3);
      const distance = Math.min(
        Infinity,
        ...near.flatMap((e) => times.map((t) => Math.abs(instant(e.occurredAt) - t))),
      );
      return { other, near, distance };
    })
    .filter((x) => x.near.length)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 5)
    .map(({ other, near }) => ({
      issueKey: other.issueKey,
      title: other.title,
      occurrenceCount: other.occurrenceCount,
      occurrences: near,
    }));
}

export function buildInspectionBundle(input: {
  db: Database.Database;
  issue: IssueGroupView;
  source: InspectionSource;
  logDir?: string;
  relatedWork?: RelatedInspectionWork[];
  firingIssues?: IssueGroupView[];
  readLogs?: typeof readSessionLogs;
}): InspectionBundle {
  const { db, issue, source } = input;
  const ownership = parseOwnership(fs.readFileSync(path.join(source.directory, 'architecture/ownership.json'), 'utf8'));
  const occurrences = issue.occurrences
    .slice()
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
    .slice(0, 5);
  const latest = occurrences.find((e) => e.id === issue.latestEventId) ?? occurrences[0];
  if (!latest) throw new Error('Problem has no occurrence evidence');
  const chain: EventView[] = [];
  const seen = new Set<string>();
  let event: EventView | undefined = latest;
  while (event && chain.length < 10 && !seen.has(event.id)) {
    seen.add(event.id);
    chain.unshift(event);
    const row: RuntimeEventRow | undefined = event.causationId
      ? (db.prepare('SELECT * FROM runtime_events WHERE id = ?').get(event.causationId) as RuntimeEventRow | undefined)
      : undefined;
    event = row ? rowToEventView(row) : undefined;
  }
  const center = instant(latest.occurredAt);
  const contextualEvents = (
    db
      .prepare(
        `SELECT * FROM runtime_events WHERE
    ((session_id = @session AND @session IS NOT NULL) OR (task_id = @task AND @task IS NOT NULL))
    AND julianday(occurred_at) BETWEEN julianday(@start) AND julianday(@end)
    ORDER BY occurred_at, rowid`,
      )
      .all({
        session: latest.sessionId,
        task: latest.taskId,
        start: new Date(center - 1800000).toISOString(),
        end: new Date(center + 1800000).toISOString(),
      }) as RuntimeEventRow[]
  ).map(rowToEventView);
  const limitations: string[] = [];
  const read = latest.sessionId
    ? (input.readLogs ?? readSessionLogs)(latest.sessionId, { limit: 10000, logDir: input.logDir })
    : { lines: [], readErrors: [] };
  const time = new Date(center);
  const seconds = time.getHours() * 3600 + time.getMinutes() * 60 + time.getSeconds();
  const logs = read.lines
    .filter((line) => {
      const m = /^\[(\d{2}):(\d{2}):(\d{2})/.exec(line);
      if (!m) return false;
      const value = +m[1] * 3600 + +m[2] * 60 + +m[3];
      return Math.min(Math.abs(value - seconds), 86400 - Math.abs(value - seconds)) <= 1800;
    })
    .map((text, index) => ({ id: `log:${index + 1}`, text }));
  if (logs.length)
    limitations.push('Host log tail is bounded to 2 MiB per file; time-only lines have no verified calendar date.');
  if (!logs.length)
    limitations.push(
      'No matching session log lines were available; absence is not proof that an action did not happen.',
    );
  limitations.push(...read.readErrors.map((e) => `Log read failed: ${e.source}`));
  const relatedIssues = relatedIssuesOf(issue, occurrences, input.firingIssues ?? []);
  const allEvents = [...occurrences, ...chain, ...contextualEvents];
  const raw = JSON.stringify(allEvents) + '\n' + logs.map((l) => l.text).join('\n');
  const files = [
    ...new Set(raw.match(/(?:src|web\/src|container\/[a-z-]+\/src)\/[\w./-]+\.[cm]?[jt]sx?/g) ?? []),
  ].filter((f) => !f.split('/').includes('..') && fs.existsSync(path.join(source.directory, f)));
  const candidates = ownership.components
    .filter(
      (component) =>
        files.some((f) => matchingComponents(f, ownership).some((c) => c.id === component.id)) ||
        allEvents.some((e) => e.detail.componentId === component.id) ||
        allEvents.some((e) => e.kind.split('.')[0] === component.id),
    )
    .map((c) => ({
      id: c.id,
      spec: c.spec,
      files: files.filter((f) => matchingComponents(f, ownership).some((x) => x.id === c.id)),
    }));
  const terms = [issue.owner, ...candidates.map((c) => c.id), ...allEvents.map((e) => e.kind)].filter(
    (x): x is string => !!x,
  );
  const relatedWork = (input.relatedWork ?? [])
    .filter(
      (w) =>
        !['done', 'withdrawn'].includes(w.status) &&
        terms.some((term) => `${w.module} ${w.title} ${w.description}`.includes(term)),
    )
    .slice(0, 10);
  const eventRevisions = [
    ...new Set(
      allEvents.flatMap((e) => [e.detail.revision, e.detail.commit].filter((x): x is string => typeof x === 'string')),
    ),
  ];
  if (eventRevisions.some((r) => r !== source.revision))
    limitations.push('Some events were recorded under a different revision; source is the current deployment only.');
  if (!eventRevisions.length) limitations.push('The runtime events do not identify their deployment revision.');
  return {
    issue,
    basis: {
      latestEventId: issue.latestEventId,
      occurrenceCount: issue.occurrenceCount,
      revision: source.revision,
      format: INSPECTION_FORMAT,
    },
    occurrences,
    chain,
    contextualEvents,
    logs,
    limitations,
    eventRevisions,
    candidates,
    relatedWork,
    relatedIssues,
    evidence: [
      ...new Set([
        ...allEvents.map((e) => e.id),
        ...relatedIssues.flatMap((r) => r.occurrences.map((e) => e.id)),
        ...logs.map((l) => l.id),
        ...files,
      ]),
    ],
    components: ownership.components.map((c) => c.id),
  };
}
