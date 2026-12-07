import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type {
  IssueInspection,
  IssueInspectionHistoryEntry,
  IssueInspectionRunInfo,
  IssueInspectionView,
} from '../../shared/contracts/issue-inspection.js';
import type { InspectionBundle } from './inspection-bundle.js';

export interface InspectionRun {
  id: string;
  issue_key: string;
  started_at: string;
  finished_at: string | null;
  task_finished_at: string | null;
  automatic: number;
  status: 'running' | 'completed' | 'failed';
  session_id: string | null;
  task_id: string | null;
  bundle_json: string;
  conclusion_json: string | null;
  error: string | null;
  model: string | null;
}
const DAY = 86400000;
export function inspectionLimit(db: Database.Database, issueKey: string, automatic: boolean, now: Date): string | null {
  if (db.prepare('SELECT 1 FROM issue_inspections WHERE issue_key=? AND task_finished_at IS NULL').get(issueKey))
    return 'running';
  if (
    automatic &&
    db
      .prepare('SELECT 1 FROM issue_inspections WHERE issue_key=? AND automatic=1 AND started_at>?')
      .get(issueKey, new Date(+now - DAY).toISOString())
  )
    return 'issue_daily_limit';
  const day = now.toISOString().slice(0, 10);
  if ((db.prepare('SELECT count(*) AS n FROM issue_inspections WHERE started_at>=?').get(day) as { n: number }).n >= 20)
    return 'daily_limit';
  return null;
}
export function beginInspection(
  db: Database.Database,
  bundle: InspectionBundle,
  automatic: boolean,
  now: Date,
  model: string | null = null,
): InspectionRun {
  return db
    .transaction(() => {
      const blocked = inspectionLimit(db, bundle.issue.issueKey, automatic, now);
      if (blocked) throw new Error(blocked);
      const id = randomUUID();
      db.prepare(
        "INSERT INTO issue_inspections(id,issue_key,started_at,automatic,status,bundle_json,model) VALUES (?,?,?,?,'running',?,?)",
      ).run(id, bundle.issue.issueKey, now.toISOString(), +automatic, JSON.stringify(bundle), model);
      return db.prepare('SELECT * FROM issue_inspections WHERE id=?').get(id) as InspectionRun;
    })
    .immediate();
}
const HISTORY_LIMIT = 20;
interface CompletedRow {
  id: string;
  conclusion_json: string;
  finished_at: string;
  automatic: number;
  model: string | null;
}
function runInfo(row: { automatic: number; model: string | null }): IssueInspectionRunInfo {
  return { automatic: row.automatic === 1, model: row.model };
}
export function inspectionView(db: Database.Database, issueKey: string, count: number): IssueInspectionView {
  const run = db
    .prepare('SELECT * FROM issue_inspections WHERE issue_key=? ORDER BY started_at DESC,rowid DESC LIMIT 1')
    .get(issueKey) as InspectionRun | undefined;
  const completed = db
    .prepare(
      "SELECT id,conclusion_json,finished_at,automatic,model FROM issue_inspections WHERE issue_key=? AND status='completed' ORDER BY started_at DESC,rowid DESC LIMIT ?",
    )
    .all(issueKey, HISTORY_LIMIT + 1) as CompletedRow[];
  const own = completed[0];
  const shared = sharedInspection(db, issueKey);
  const useShared = !!shared && (!own || shared.finished_at > own.finished_at);
  const source: (CompletedRow & { occurrence_count?: number }) | undefined = useShared ? shared : own;
  const latest = source ? (JSON.parse(source.conclusion_json) as IssueInspection) : null;
  const counted = useShared ? shared.occurrence_count : latest?.basis.occurrenceCount;
  const earlier = (useShared ? completed : completed.slice(1)).slice(0, HISTORY_LIMIT);
  const history: IssueInspectionHistoryEntry[] = earlier.map((row) => {
    const conclusion = JSON.parse(row.conclusion_json) as IssueInspection;
    return { ...runInfo(row), inspectedAt: conclusion.inspectedAt ?? row.finished_at, summary: conclusion.cause.text };
  });
  return {
    latest,
    latestBy: source ? runInfo(source) : null,
    history,
    run: run ? { status: run.status, startedAt: run.started_at, finishedAt: run.finished_at, error: run.error } : null,
    newOccurrences: counted === undefined ? 0 : Math.max(0, count - counted),
  };
}
export function sharedInspection(db: Database.Database, issueKey: string) {
  return db
    .prepare(
      `SELECT i.id,i.conclusion_json,i.finished_at,i.automatic,i.model,c.occurrence_count FROM issue_inspection_coverage c
       JOIN issue_inspections i ON i.id=c.inspection_id
       WHERE c.issue_key=? AND i.status='completed' ORDER BY i.finished_at DESC LIMIT 1`,
    )
    .get(issueKey) as (CompletedRow & { occurrence_count: number }) | undefined;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object');
  return value as Record<string, unknown>;
}
function text(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 12000)
    throw new Error('Expected nonempty bounded text');
}
function short(value: unknown, field: string, max: number): asserts value is string {
  text(value);
  if (Array.from(value).length > max)
    throw new Error(`${field} exceeds ${max} characters; keep it plain and move technical detail to details`);
}
function strings(value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || value.length > 200 || value.some((v) => typeof v !== 'string' || !v || v.length > 12000))
    throw new Error('Expected bounded string list');
}
const NODE_KINDS = ['actor', 'module', 'stage', 'external', 'store', 'function'];
const NODE_STATES = ['ok', 'broken', 'skipped'];
const LINK_STATES = ['happened', 'rejected', 'skipped'];
function oneOf(value: unknown, allowed: string[], field: string): void {
  if (!allowed.includes(String(value))) throw new Error(`${field} must be one of ${allowed.join(', ')}`);
}
function label(value: unknown, field: string, max: number): asserts value is string {
  if (/[\\/]|\.(?:md|[cm]?[jt]sx?)$/i.test(String(value)))
    throw new Error(`${field} must be a plain name, not a file path`);
  short(value, field, max);
}
function list(value: unknown, field: string, max: number, required = false): unknown[] {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.length > max || (required && !value.length))
    throw new Error(`${field} must be a list of ${required ? 1 : 0} to ${max} entries`);
  return value;
}
function time(value: unknown, field: string): void {
  if (
    value !== undefined &&
    (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value)))
  )
    throw new Error(`${field} must be an ISO time`);
}
function validatePath(
  route: Record<string, unknown>,
  bundle: InspectionBundle,
  fieldEvidence: Record<string, unknown>,
  evidence: (refs: unknown) => void,
): void {
  oneOf(route.scale, ['system', 'module', 'code'], 'path.scale');
  const files = (refs: string[]) => refs.filter((r) => r.includes('/'));
  const groups = new Set<string>();
  for (const group of list(route.groups, 'path.groups', 6).map(object)) {
    if (typeof group.id !== 'string' || !/^[\w-]{1,40}$/.test(group.id) || groups.has(group.id))
      throw new Error('path.groups.id must be a unique short id');
    groups.add(group.id);
    label(group.name, 'path.groups.name', 20);
  }
  const nodes = new Map<string, Record<string, unknown>>();
  for (const node of list(route.nodes, 'path.nodes', 12, true).map(object)) {
    if (typeof node.id !== 'string' || !/^[\w-]{1,40}$/.test(node.id) || nodes.has(node.id))
      throw new Error('path.nodes.id must be a unique short id');
    nodes.set(node.id, node);
    oneOf(node.kind, NODE_KINDS, 'path.nodes.kind');
    label(node.name, 'path.nodes.name', 20);
    if (node.note !== undefined) short(node.note, 'path.nodes.note', 40);
    oneOf(node.state, NODE_STATES, 'path.nodes.state');
    if (node.group !== undefined && !groups.has(String(node.group)))
      throw new Error('path.nodes.group must be an id from path.groups');
    if (node.items !== undefined && node.rules !== undefined)
      throw new Error('A path node has items or rules, not both');
    for (const item of list(node.items, 'path.nodes.items', 8).map(object)) {
      label(item.name, 'path.nodes.items.name', 20);
      oneOf(item.state, NODE_STATES, 'path.nodes.items.state');
    }
    for (const rule of list(node.rules, 'path.nodes.rules', 8).map(object)) {
      label(rule.name, 'path.nodes.rules.name', 20);
      if (typeof rule.allowed !== 'boolean' || (rule.hit !== undefined && typeof rule.hit !== 'boolean'))
        throw new Error('path.nodes.rules need allowed and an optional hit as booleans');
    }
    evidence(node.evidence);
  }
  for (const link of list(route.links, 'path.links', 20).map(object)) {
    const from = nodes.get(String(link.from));
    if (!from || !nodes.has(String(link.to)) || link.from === link.to)
      throw new Error('path.links must connect two different ids from path.nodes');
    if (link.label !== undefined) short(link.label, 'path.links.label', 20);
    if (link.break !== undefined) short(link.break, 'path.links.break', 20);
    oneOf(link.state, LINK_STATES, 'path.links.state');
    if (link.via !== undefined && !groups.has(String(link.via)))
      throw new Error('path.links.via must be an id from path.groups');
    if (link.via !== undefined && [...nodes.values()].some((n) => n.group === link.via))
      throw new Error('path.links.via must be a group without nodes');
    if (link.returns !== undefined && typeof link.returns !== 'boolean')
      throw new Error('path.links.returns must be a boolean');
    const names = list(from.items, 'path.nodes.items', 8).map((i) => (i as { name: string }).name);
    for (const item of list(link.items, 'path.links.items', 8))
      if (!names.includes(String(item))) throw new Error('path.links.items must name items of the from node');
    oneOf(link.source, ['event', 'code'], 'path.links.source');
    evidence(link.evidence);
    const refs = link.evidence as string[];
    if (link.source === 'code' && !files(refs).length)
      throw new Error('A code link must cite the source file it was read from');
    if (link.source === 'event' && files(refs).length === refs.length)
      throw new Error('An event link must cite a runtime event or log line');
  }
  const timeline = list(route.timeline, 'path.timeline', 8).map(object);
  for (const row of timeline) {
    label(row.name, 'path.timeline.name', 20);
    if (row.cadence !== undefined) short(row.cadence, 'path.timeline.cadence', 12);
    for (const field of ['lastOkAt', 'failingSince', 'lastFailAt'] as const) time(row[field], `path.timeline.${field}`);
    const attempts = list(row.attempts, 'path.timeline.attempts', 48);
    for (const attempt of attempts) time(attempt, 'path.timeline.attempts');
    if (!row.lastOkAt && !row.failingSince && !row.lastFailAt && !attempts.length)
      throw new Error('path.timeline rows need at least one time');
  }
  if (timeline.length) evidence(fieldEvidence.timeline);
  if (route.after !== undefined) {
    short(route.after, 'path.after', 80);
    evidence(fieldEvidence.after);
  }
}
export function validateInspection(value: unknown, bundle: InspectionBundle): IssueInspection {
  const x = object(value);
  const basis = object(x.basis);
  if (x.issueKey !== bundle.issue.issueKey || JSON.stringify(basis) !== JSON.stringify(bundle.basis)) {
    if (
      x.issueKey !== bundle.issue.issueKey ||
      basis.latestEventId !== bundle.basis.latestEventId ||
      basis.occurrenceCount !== bundle.basis.occurrenceCount ||
      basis.revision !== bundle.basis.revision ||
      basis.format !== bundle.basis.format
    )
      throw new Error('Conclusion basis does not match the evidence bundle');
  }
  const allowed = new Set(bundle.evidence);
  const evidence = (refs: unknown): void => {
    if (refs === undefined) throw new Error('Missing or unknown evidence');
    strings(refs);
    if (!refs.length || refs.some((r) => !allowed.has(r))) throw new Error('Missing or unknown evidence');
  };
  evidence(x.evidence);
  const location = object(x.location);
  short(location.summary, 'location.summary', 60);
  strings(location.components);
  if (!location.components.length || location.components.some((c) => !bundle.components.includes(c)))
    throw new Error('Unknown component');
  const cause = object(x.cause);
  short(cause.text, 'cause.text', 120);
  if (!['unknown', 'partial', 'known'].includes(String(cause.status))) throw new Error('Invalid cause status');
  if (cause.status !== 'known' || cause.missing !== undefined) short(cause.missing, 'cause.missing', 80);
  short(x.impact, 'impact', 120);
  if (x.pattern !== undefined) short(x.pattern, 'pattern', 80);
  if (x.details !== undefined) text(x.details);
  strings(x.relatedWork);
  if (x.relatedWork.some((id) => !bundle.relatedWork.some((w) => w.id === id)))
    throw new Error('Unknown related work item');
  const action = object(x.action);
  short(action.text, 'action.text', 160);
  if (typeof action.needed !== 'boolean') throw new Error('Invalid action');
  const fieldEvidence = object(x.fieldEvidence);
  for (const field of [
    'location',
    'cause',
    'impact',
    'action',
    ...(x.pattern ? ['pattern'] : []),
    ...(x.relatedWork.length ? ['relatedWork'] : []),
  ])
    evidence(fieldEvidence[field]);
  validatePath(object(x.path), bundle, fieldEvidence, evidence);
  const merged = x.mergedIssues ?? [];
  strings(merged);
  const candidates = bundle.relatedIssues ?? [];
  if (merged.some((key) => !candidates.some((r) => r.issueKey === key)) || new Set(merged).size !== merged.length)
    throw new Error('mergedIssues may list only keys from bundle.relatedIssues');
  if (merged.length) evidence(fieldEvidence.mergedIssues);
  return x as unknown as IssueInspection;
}
export function completeInspection(
  db: Database.Database,
  run: InspectionRun,
  value: unknown,
  now = new Date(),
): IssueInspection {
  if (run.status !== 'running' || +now - Date.parse(run.started_at) >= 600000) throw new Error('Inspection expired');
  const bundle = JSON.parse(run.bundle_json) as InspectionBundle;
  const conclusion = validateInspection(value, bundle);
  conclusion.session = run.session_id!;
  conclusion.inspectedAt = now.toISOString();
  const merged = ((value as { mergedIssues?: string[] }).mergedIssues ?? []).map((key) =>
    bundle.relatedIssues.find((r) => r.issueKey === key)!,
  );
  if (merged.length)
    conclusion.mergedIssues = [
      { issueKey: bundle.issue.issueKey, title: bundle.issue.title },
      ...merged.map((r) => ({ issueKey: r.issueKey, title: r.title })),
    ];
  else delete conclusion.mergedIssues;
  db.transaction(() => {
    const result = db
      .prepare(
        "UPDATE issue_inspections SET status='completed',finished_at=?,conclusion_json=? WHERE id=? AND status='running'",
      )
      .run(conclusion.inspectedAt, JSON.stringify(conclusion), run.id);
    if (result.changes !== 1) throw new Error('Inspection is no longer running');
    const cover = db.prepare(
      'INSERT INTO issue_inspection_coverage(inspection_id,issue_key,occurrence_count) VALUES (?,?,?)',
    );
    for (const r of merged) cover.run(run.id, r.issueKey, r.occurrenceCount);
  })();
  return conclusion;
}
