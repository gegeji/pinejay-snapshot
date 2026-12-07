import { createHash } from 'node:crypto';

import { getDb } from './connection.js';
import { newId } from '../contracts/shared/ids.js';
import { toIsoInstant } from '../util/sqlite-time.js';

export type NmemAuditOutcome = 'clean' | 'findings' | 'insufficient_evidence';
export type NmemAuditSeverity = 'none' | 'low' | 'medium' | 'high' | 'critical';
export type NmemAuditPhase =
  | 'candidate_selection'
  | 'memory_inspection'
  | 'source_reconstruction'
  | 'timeline_reconstruction'
  | 'counterevidence_search'
  | 'synthesis';
export type NmemAuditSourceType = 'memory' | 'thread' | 'artifact' | 'evolves' | 'feed';

export interface NmemAuditSourceRef {
  type: NmemAuditSourceType;
  id: string;
}

export interface NmemAuditTraceStep {
  index: number;
  phase: NmemAuditPhase;
  tool: string;
  query: string;
  input_summary?: string;
  result_count?: number | null;
  result_sample?: string | null;
  source_refs: NmemAuditSourceRef[];
  error?: string | null;
  duration_ms?: number | null;
}

export interface NmemAuditMaterial {
  source_type: NmemAuditSourceType;
  source_ref: string;
  captured_at: string;
  source_hash: string;
  title?: string;
  excerpt: string;
  metadata?: Record<string, unknown>;
}

export interface NmemAuditFinding {
  title: string;
  current_state: string;
  finding: string;
  evidence_refs: string[];
  risk?: string;
}

export interface NmemAuditReportPayload {
  schema_version: 1;
  outcome: NmemAuditOutcome;
  severity: NmemAuditSeverity;
  title: string;
  scope: string;
  trigger: string;
  executive_conclusion: string;
  current_state: string;
  trace: NmemAuditTraceStep[];
  material: NmemAuditMaterial[];
  findings: NmemAuditFinding[];
  counterevidence: {
    searched: string[];
    result: string;
    missing_evidence?: string[];
  };
  rationale: string;
  run_at?: string;
  completed_at?: string;
  transcript_ref?: string;
}

export interface NmemAuditReportRow {
  id: string;
  schema_version: number;
  source_task_id: string;
  source_series_id: string | null;
  source_session_id: string;
  run_at: string;
  completed_at: string;
  outcome: NmemAuditOutcome;
  severity: NmemAuditSeverity;
  title: string;
  scope: string;
  trigger_reason: string;
  trace_json: string;
  material_json: string;
  findings_json: string;
  counterevidence_json: string;
  rationale: string;
  report_json: string;
  report_hash: string;
  model: string | null;
  transcript_ref: string | null;
  created_at: string;
}

export interface NmemAuditReportView {
  id: string;
  sourceTaskId: string;
  sourceSeriesId: string | null;
  sourceSessionId: string;
  runAt: string;
  completedAt: string;
  outcome: NmemAuditOutcome;
  severity: NmemAuditSeverity;
  title: string;
  scope: string;
  trigger: string;
  model: string | null;
  transcriptRef: string | null;
  report: NmemAuditReportPayload;
}

const PHASES = new Set<NmemAuditPhase>([
  'candidate_selection',
  'memory_inspection',
  'source_reconstruction',
  'timeline_reconstruction',
  'counterevidence_search',
  'synthesis',
]);
const SOURCE_TYPES = new Set<NmemAuditSourceType>(['memory', 'thread', 'artifact', 'evolves', 'feed']);
const OUTCOMES = new Set<NmemAuditOutcome>(['clean', 'findings', 'insufficient_evidence']);
const SEVERITIES = new Set<NmemAuditSeverity>(['none', 'low', 'medium', 'high', 'critical']);
const STEP_SAMPLE_LIMIT = 2_000;
const EXCERPT_LIMIT = 8_000;
const MAX_TRACE_STEPS = 100;
const MAX_MATERIAL = 100;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${field} is required`);
  return value.trim();
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function optionalIsoTimestamp(value: unknown, field: string): string | undefined {
  const trimmed = optionalText(value);
  if (trimmed === undefined) return undefined;
  const iso = toIsoInstant(trimmed);
  if (iso === null) throw new Error(`${field} must be a valid timestamp`);
  return iso;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '').map((v) => v.trim())
    : [];
}

function cap(value: string | undefined, limit: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

export function normalizeNmemAuditReport(value: unknown): NmemAuditReportPayload {
  const raw = object(value);
  if (!raw) throw new Error('report must be an object');
  if (raw.schema_version !== 1) throw new Error('schema_version must be 1');
  if (!OUTCOMES.has(raw.outcome as NmemAuditOutcome)) throw new Error('unsupported audit outcome');
  if (!SEVERITIES.has(raw.severity as NmemAuditSeverity)) throw new Error('unsupported audit severity');

  const traceRaw = Array.isArray(raw.trace) ? raw.trace : [];
  if (traceRaw.length === 0 || traceRaw.length > MAX_TRACE_STEPS) {
    throw new Error(`trace must contain 1-${MAX_TRACE_STEPS} steps`);
  }
  const trace = traceRaw.map((entry, index): NmemAuditTraceStep => {
    const step = object(entry);
    if (!step) throw new Error(`trace[${index}] must be an object`);
    const phase = step.phase as NmemAuditPhase;
    if (!PHASES.has(phase)) throw new Error(`trace[${index}].phase is invalid`);
    const refs = Array.isArray(step.source_refs)
      ? step.source_refs.map((ref, refIndex): NmemAuditSourceRef => {
          const source = object(ref);
          if (!source || !SOURCE_TYPES.has(source.type as NmemAuditSourceType)) {
            throw new Error(`trace[${index}].source_refs[${refIndex}] is invalid`);
          }
          return { type: source.type as NmemAuditSourceType, id: text(source.id, `trace[${index}].source_refs.id`) };
        })
      : [];
    return {
      index: Number.isInteger(step.index) ? Number(step.index) : index + 1,
      phase,
      tool: text(step.tool, `trace[${index}].tool`),
      query: text(step.query, `trace[${index}].query`),
      input_summary: optionalText(step.input_summary),
      result_count: step.result_count === null ? null : finiteNumber(step.result_count),
      result_sample: cap(optionalText(step.result_sample), STEP_SAMPLE_LIMIT) ?? null,
      source_refs: refs,
      error: optionalText(step.error) ?? null,
      duration_ms: step.duration_ms === null ? null : finiteNumber(step.duration_ms),
    };
  });

  if (!trace.some((step) => step.phase === 'memory_inspection' || step.phase === 'source_reconstruction')) {
    throw new Error('trace must include memory or source inspection');
  }
  if (!trace.some((step) => step.phase === 'counterevidence_search')) {
    throw new Error('trace must include counterevidence_search');
  }

  const materialRaw = Array.isArray(raw.material) ? raw.material : [];
  if (materialRaw.length > MAX_MATERIAL) throw new Error(`material exceeds ${MAX_MATERIAL} items`);
  const material = materialRaw.map((entry, index): NmemAuditMaterial => {
    const item = object(entry);
    if (!item || !SOURCE_TYPES.has(item.source_type as NmemAuditSourceType)) {
      throw new Error(`material[${index}].source_type is invalid`);
    }
    return {
      source_type: item.source_type as NmemAuditSourceType,
      source_ref: text(item.source_ref, `material[${index}].source_ref`),
      captured_at: text(item.captured_at, `material[${index}].captured_at`),
      source_hash: text(item.source_hash, `material[${index}].source_hash`),
      title: optionalText(item.title),
      excerpt: cap(text(item.excerpt, `material[${index}].excerpt`), EXCERPT_LIMIT)!,
      metadata: object(item.metadata) ?? undefined,
    };
  });

  const findingsRaw = Array.isArray(raw.findings) ? raw.findings : [];
  const findings = findingsRaw.map((entry, index): NmemAuditFinding => {
    const finding = object(entry);
    if (!finding) throw new Error(`findings[${index}] must be an object`);
    return {
      title: text(finding.title, `findings[${index}].title`),
      current_state: text(finding.current_state, `findings[${index}].current_state`),
      finding: text(finding.finding, `findings[${index}].finding`),
      evidence_refs: stringList(finding.evidence_refs),
      risk: optionalText(finding.risk),
    };
  });

  const outcome = raw.outcome as NmemAuditOutcome;
  if (outcome === 'findings') {
    if (findings.length === 0) throw new Error('findings outcome requires findings');
    if (material.length < 2) throw new Error('findings outcome requires at least two material items');
    if (!material.some((item) => item.source_type === 'thread' || item.source_type === 'artifact')) {
      throw new Error('findings outcome requires original thread or artifact evidence');
    }
  } else if (findings.length > 0) {
    throw new Error(`${outcome} outcome cannot contain findings`);
  }

  const counterRaw = object(raw.counterevidence);
  if (!counterRaw) throw new Error('counterevidence is required');
  const counterevidence = {
    searched: stringList(counterRaw.searched),
    result: text(counterRaw.result, 'counterevidence.result'),
    missing_evidence: stringList(counterRaw.missing_evidence),
  };
  if (counterevidence.searched.length === 0) throw new Error('counterevidence.searched must not be empty');
  if (outcome === 'insufficient_evidence' && counterevidence.missing_evidence.length === 0) {
    throw new Error('insufficient_evidence requires missing_evidence');
  }

  return {
    schema_version: 1,
    outcome,
    severity: raw.severity as NmemAuditSeverity,
    title: text(raw.title, 'title'),
    scope: text(raw.scope, 'scope'),
    trigger: text(raw.trigger, 'trigger'),
    executive_conclusion: text(raw.executive_conclusion, 'executive_conclusion'),
    current_state: text(raw.current_state, 'current_state'),
    trace,
    material,
    findings,
    counterevidence,
    rationale: text(raw.rationale, 'rationale'),
    run_at: optionalIsoTimestamp(raw.run_at, 'run_at'),
    completed_at: optionalIsoTimestamp(raw.completed_at, 'completed_at'),
    transcript_ref: optionalText(raw.transcript_ref),
  };
}

function stableHash(payload: NmemAuditReportPayload): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function insertNmemAuditReport(input: {
  sourceTaskId: string;
  sourceSeriesId?: string | null;
  sourceSessionId: string;
  model?: string | null;
  report: unknown;
  taskTimestamp?: string | null;
}): { report: NmemAuditReportView; replayed: boolean } {
  const report = normalizeNmemAuditReport(input.report);
  const hash = stableHash(report);
  const existing = getDb()
    .prepare('SELECT * FROM nmem_audit_reports WHERE source_task_id = ?')
    .get(input.sourceTaskId) as NmemAuditReportRow | undefined;
  if (existing) {
    if (existing.report_hash !== hash) throw new Error('this task already submitted a different audit report');
    return { report: rowToView(existing), replayed: true };
  }

  const now = new Date().toISOString();
  const row: NmemAuditReportRow = {
    id: newId('nmem-audit'),
    schema_version: 1,
    source_task_id: input.sourceTaskId,
    source_series_id: input.sourceSeriesId ?? null,
    source_session_id: input.sourceSessionId,
    run_at: report.run_at ?? input.taskTimestamp ?? now,
    completed_at: report.completed_at ?? now,
    outcome: report.outcome,
    severity: report.severity,
    title: report.title,
    scope: report.scope,
    trigger_reason: report.trigger,
    trace_json: JSON.stringify(report.trace),
    material_json: JSON.stringify(report.material),
    findings_json: JSON.stringify(report.findings),
    counterevidence_json: JSON.stringify(report.counterevidence),
    rationale: report.rationale,
    report_json: JSON.stringify(report),
    report_hash: hash,
    model: input.model ?? null,
    transcript_ref: report.transcript_ref ?? null,
    created_at: now,
  };
  getDb()
    .prepare(
      `INSERT INTO nmem_audit_reports (
         id, schema_version, source_task_id, source_series_id, source_session_id,
         run_at, completed_at, outcome, severity, title, scope, trigger_reason,
         trace_json, material_json, findings_json, counterevidence_json, rationale,
         report_json, report_hash, model, transcript_ref, created_at
       ) VALUES (
         @id, @schema_version, @source_task_id, @source_series_id, @source_session_id,
         @run_at, @completed_at, @outcome, @severity, @title, @scope, @trigger_reason,
         @trace_json, @material_json, @findings_json, @counterevidence_json, @rationale,
         @report_json, @report_hash, @model, @transcript_ref, @created_at
       )`,
    )
    .run(row);
  return { report: rowToView(row), replayed: false };
}

function rowToView(row: NmemAuditReportRow): NmemAuditReportView {
  return {
    id: row.id,
    sourceTaskId: row.source_task_id,
    sourceSeriesId: row.source_series_id,
    sourceSessionId: row.source_session_id,
    runAt: row.run_at,
    completedAt: row.completed_at,
    outcome: row.outcome,
    severity: row.severity,
    title: row.title,
    scope: row.scope,
    trigger: row.trigger_reason,
    model: row.model,
    transcriptRef: row.transcript_ref,
    report: JSON.parse(row.report_json) as NmemAuditReportPayload,
  };
}

export function listNmemAuditReports(
  limit = 100,
  since: string | null = null,
  until: string | null = null,
): NmemAuditReportView[] {
  const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 100;
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (since) {
    clauses.push('completed_at >= ?');
    params.push(since);
  }
  if (until) {
    clauses.push('completed_at <= ?');
    params.push(until);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(safeLimit);
  return (
    getDb()
      .prepare(`SELECT * FROM nmem_audit_reports ${where} ORDER BY completed_at DESC, created_at DESC, id DESC LIMIT ?`)
      .all(...params) as NmemAuditReportRow[]
  ).map(rowToView);
}

export function getNmemAuditReportByTaskId(taskId: string): NmemAuditReportView | null {
  const row = getDb().prepare('SELECT * FROM nmem_audit_reports WHERE source_task_id = ?').get(taskId) as
    NmemAuditReportRow | undefined;
  return row ? rowToView(row) : null;
}

export interface NmemAuditReportSummary {
  id: string;
  outcome: NmemAuditOutcome;
  severity: NmemAuditSeverity;
  title: string;
  findingCount: number;
  primaryFindingTitle: string | null;
}

export function getNmemAuditReportSummariesByTaskIds(taskIds: string[]): Map<string, NmemAuditReportSummary> {
  if (taskIds.length === 0) return new Map();
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = getDb()
    .prepare(
      `SELECT source_task_id, id, outcome, severity, title,
              json_array_length(report_json, '$.findings') AS finding_count,
              json_extract(report_json, '$.findings[0].title') AS primary_finding_title
         FROM nmem_audit_reports
        WHERE source_task_id IN (${placeholders})`,
    )
    .all(...taskIds) as Array<{
    source_task_id: string;
    id: string;
    outcome: NmemAuditOutcome;
    severity: NmemAuditSeverity;
    title: string;
    finding_count: number | null;
    primary_finding_title: string | null;
  }>;
  return new Map(
    rows.map((row) => [
      row.source_task_id,
      {
        id: row.id,
        outcome: row.outcome,
        severity: row.severity,
        title: row.title,
        findingCount: row.finding_count ?? 0,
        primaryFindingTitle: row.primary_finding_title,
      },
    ]),
  );
}

export function getNmemAuditReportsByTaskIds(taskIds: string[]): Map<string, NmemAuditReportView> {
  if (taskIds.length === 0) return new Map();
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = getDb()
    .prepare(`SELECT * FROM nmem_audit_reports WHERE source_task_id IN (${placeholders})`)
    .all(...taskIds) as NmemAuditReportRow[];
  return new Map(rows.map((row) => [row.source_task_id, rowToView(row)]));
}
