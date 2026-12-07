export const NMEM_GOVERNANCE_ACTION = 'nmem_governance_approval';
export const NMEM_GOVERNANCE_PUBLISH_ACTION = 'nmem_governance_publish';
export const NMEM_GOVERNANCE_REVISION_REASON_ACTION = 'nmem_governance_revision_reason';

export type NmemGovernanceVisibility = 'private' | 'shareable';

export interface NmemGovernanceComparisonSide {
  label: string;
  date: string;
  summary: string;
  still_valid: string[];
  superseded: string[];
}

export interface NmemGovernanceFact {
  at: string;
  title: string;
  explanation: string;
  evidence_refs: string[];
}

export interface NmemGovernanceRevision {
  of_case_id: string;
  feedback_summary: string;
  addressed_feedback: string[];
  changes: string[];
}

export interface NmemGovernanceCase {
  case_id: string;
  title: string;
  scope: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  trigger: string;
  executive_conclusion: string;
  current_state: string;
  visibility: NmemGovernanceVisibility;
  comparison: {
    older: NmemGovernanceComparisonSide;
    current: NmemGovernanceComparisonSide;
  };
  fact_chain: NmemGovernanceFact[];
  timeline: Array<{ at: string; event: string; state?: string }>;
  evidence: Array<{ source_type: string; source_ref: string; finding: string; excerpt?: string }>;
  counterevidence_search: string;
  root_causes: string[];
  risks: string[];
  change_preview: { remove: string; write: string; retain: string };
  decision: {
    question: string;
    options: Array<{ id: string; label: string; tradeoff?: string }>;
    recommended_option: string;
    recommendation_reason: string;
  };
  operations: NmemGovernanceOperation[];
  revision?: NmemGovernanceRevision;
}

export type NmemGovernanceOperation = {
  op: 'update' | 'archive' | 'deprecate' | 'supersede' | 'move' | 'forget' | 'delete';
  reason: string;
  memory_id?: string;
  memory_ids?: string[];
  replacement_id?: string;
  to_space?: string;
  title?: string;
  content?: string;
  importance?: number;
  unit_type?: string;
  space?: string;
};

const OPS = new Set<NmemGovernanceOperation['op']>([
  'update',
  'archive',
  'deprecate',
  'supersede',
  'move',
  'forget',
  'delete',
]);

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function strings(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((item) => !nonEmpty(item))) return null;
  return value.map((item) => String(item).trim());
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export interface GovernanceParseFailure {
  path?: string;
}

function reject(failure: GovernanceParseFailure | undefined, path: string): null {
  if (failure && failure.path === undefined) failure.path = path;
  return null;
}

export function parseGovernanceOperations(
  value: unknown,
  failure?: GovernanceParseFailure,
): NmemGovernanceOperation[] | null {
  if (!Array.isArray(value) || value.length === 0) return reject(failure, 'operations');
  const parsed: NmemGovernanceOperation[] = [];
  for (const [index, raw] of value.entries()) {
    const at = `operations[${index}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return reject(failure, at);
    const item = raw as Record<string, unknown>;
    if (!nonEmpty(item.op) || !OPS.has(item.op as NmemGovernanceOperation['op'])) return reject(failure, `${at}.op`);
    if (!nonEmpty(item.reason)) return reject(failure, `${at}.reason`);
    const op = item.op as NmemGovernanceOperation['op'];
    const memoryId = nonEmpty(item.memory_id) ? item.memory_id : undefined;
    const memoryIds = Array.isArray(item.memory_ids) ? item.memory_ids.filter(nonEmpty) : undefined;
    if (op === 'move' || op === 'delete') {
      if (!memoryId && (!memoryIds || memoryIds.length === 0)) return reject(failure, `${at}.memory_id|memory_ids`);
    } else if (!memoryId) {
      return reject(failure, `${at}.memory_id`);
    }
    if (op === 'move' && !nonEmpty(item.to_space)) return reject(failure, `${at}.to_space`);
    if (op === 'supersede' && !nonEmpty(item.replacement_id)) return reject(failure, `${at}.replacement_id`);
    if (
      op === 'update' &&
      !nonEmpty(item.title) &&
      !nonEmpty(item.content) &&
      typeof item.importance !== 'number' &&
      !nonEmpty(item.unit_type) &&
      !nonEmpty(item.space)
    ) {
      return reject(failure, `${at}: update needs at least one changed field`);
    }
    parsed.push({
      op,
      reason: item.reason.trim(),
      memory_id: memoryId,
      memory_ids: memoryIds && memoryIds.length > 0 ? memoryIds : undefined,
      replacement_id: nonEmpty(item.replacement_id) ? item.replacement_id : undefined,
      to_space: nonEmpty(item.to_space) ? item.to_space : undefined,
      title: nonEmpty(item.title) ? item.title : undefined,
      content: nonEmpty(item.content) ? item.content : undefined,
      importance: typeof item.importance === 'number' ? item.importance : undefined,
      unit_type: nonEmpty(item.unit_type) ? item.unit_type : undefined,
      space: nonEmpty(item.space) ? item.space : undefined,
    });
  }
  return parsed;
}

function parseComparisonSide(
  value: unknown,
  failure: GovernanceParseFailure | undefined,
  at: string,
): NmemGovernanceComparisonSide | null {
  const raw = record(value);
  if (!raw) return reject(failure, at);
  if (!nonEmpty(raw.label)) return reject(failure, `${at}.label`);
  if (!nonEmpty(raw.date)) return reject(failure, `${at}.date`);
  if (!nonEmpty(raw.summary)) return reject(failure, `${at}.summary`);
  const stillValid = strings(raw.still_valid);
  const superseded = strings(raw.superseded);
  if (!stillValid || stillValid.length === 0) return reject(failure, `${at}.still_valid`);
  if (!superseded) return reject(failure, `${at}.superseded`);
  return {
    label: raw.label.trim(),
    date: raw.date.trim(),
    summary: raw.summary.trim(),
    still_valid: stillValid,
    superseded,
  };
}

export function parseGovernanceCase(value: unknown, failure?: GovernanceParseFailure): NmemGovernanceCase | null {
  const raw = record(value);
  if (!raw) return reject(failure, 'case');
  const severity = raw.severity;
  if (!['low', 'medium', 'high', 'critical'].includes(String(severity))) return reject(failure, 'severity');
  for (const key of [
    'case_id',
    'title',
    'scope',
    'trigger',
    'executive_conclusion',
    'current_state',
    'counterevidence_search',
  ]) {
    if (!nonEmpty(raw[key])) return reject(failure, key);
  }

  const comparison = record(raw.comparison);
  const older = parseComparisonSide(comparison?.older, failure, 'comparison.older');
  const current = parseComparisonSide(comparison?.current, failure, 'comparison.current');
  if (!older || !current) return null;

  if (!Array.isArray(raw.fact_chain) || raw.fact_chain.length < 2) return reject(failure, 'fact_chain');
  const factChain: NmemGovernanceFact[] = [];
  for (const [index, value] of raw.fact_chain.entries()) {
    const at = `fact_chain[${index}]`;
    const fact = record(value);
    if (!fact) return reject(failure, at);
    if (!nonEmpty(fact.at)) return reject(failure, `${at}.at`);
    if (!nonEmpty(fact.title)) return reject(failure, `${at}.title`);
    if (!nonEmpty(fact.explanation)) return reject(failure, `${at}.explanation`);
    const refs = strings(fact.evidence_refs);
    if (!refs) return reject(failure, `${at}.evidence_refs`);
    factChain.push({
      at: fact.at.trim(),
      title: fact.title.trim(),
      explanation: fact.explanation.trim(),
      evidence_refs: refs,
    });
  }

  if (!Array.isArray(raw.timeline) || raw.timeline.length < 2) return reject(failure, 'timeline');
  const timeline: NmemGovernanceCase['timeline'] = [];
  for (const [index, value] of raw.timeline.entries()) {
    const at = `timeline[${index}]`;
    const event = record(value);
    if (!event) return reject(failure, at);
    if (!nonEmpty(event.at)) return reject(failure, `${at}.at`);
    if (!nonEmpty(event.event)) return reject(failure, `${at}.event`);
    timeline.push({
      at: event.at.trim(),
      event: event.event.trim(),
      state: nonEmpty(event.state) ? event.state.trim() : undefined,
    });
  }

  if (!Array.isArray(raw.evidence) || raw.evidence.length < 2) return reject(failure, 'evidence');
  const evidence: NmemGovernanceCase['evidence'] = [];
  for (const [index, value] of raw.evidence.entries()) {
    const at = `evidence[${index}]`;
    const item = record(value);
    if (!item) return reject(failure, at);
    if (!nonEmpty(item.source_type)) return reject(failure, `${at}.source_type`);
    if (!nonEmpty(item.source_ref)) return reject(failure, `${at}.source_ref`);
    if (!nonEmpty(item.finding)) return reject(failure, `${at}.finding`);
    evidence.push({
      source_type: item.source_type.trim(),
      source_ref: item.source_ref.trim(),
      finding: item.finding.trim(),
      excerpt: nonEmpty(item.excerpt) ? item.excerpt.trim() : undefined,
    });
  }
  if (!evidence.some((item) => item.source_type === 'thread' || item.source_type === 'artifact')) {
    return reject(failure, 'evidence: needs at least one thread or artifact source');
  }

  const rootCauses = strings(raw.root_causes);
  if (!rootCauses?.length) return reject(failure, 'root_causes');
  const risks = strings(raw.risks);
  if (!risks?.length) return reject(failure, 'risks');

  const change = record(raw.change_preview);
  if (!change) return reject(failure, 'change_preview');
  if (!nonEmpty(change.remove)) return reject(failure, 'change_preview.remove');
  if (!nonEmpty(change.write)) return reject(failure, 'change_preview.write');
  if (!nonEmpty(change.retain)) return reject(failure, 'change_preview.retain');

  const decision = record(raw.decision);
  if (!decision) return reject(failure, 'decision');
  if (!nonEmpty(decision.question)) return reject(failure, 'decision.question');
  if (!nonEmpty(decision.recommended_option)) return reject(failure, 'decision.recommended_option');
  if (!nonEmpty(decision.recommendation_reason)) return reject(failure, 'decision.recommendation_reason');
  if (!Array.isArray(decision.options) || decision.options.length < 2) return reject(failure, 'decision.options');
  const options: NmemGovernanceCase['decision']['options'] = [];
  for (const [index, value] of decision.options.entries()) {
    const at = `decision.options[${index}]`;
    const option = record(value);
    if (!option) return reject(failure, at);
    if (!nonEmpty(option.id)) return reject(failure, `${at}.id`);
    if (!nonEmpty(option.label)) return reject(failure, `${at}.label`);
    options.push({
      id: option.id.trim(),
      label: option.label.trim(),
      tradeoff: nonEmpty(option.tradeoff) ? option.tradeoff.trim() : undefined,
    });
  }

  const operations = parseGovernanceOperations(raw.operations, failure);
  if (!operations) return null;
  let revision: NmemGovernanceRevision | undefined;
  if (raw.revision !== undefined) {
    const value = record(raw.revision);
    if (!value) return reject(failure, 'revision');
    if (!nonEmpty(value.of_case_id)) return reject(failure, 'revision.of_case_id');
    if (!nonEmpty(value.feedback_summary)) return reject(failure, 'revision.feedback_summary');
    const addressedFeedback = strings(value.addressed_feedback);
    if (!addressedFeedback?.length) return reject(failure, 'revision.addressed_feedback');
    const changes = strings(value.changes);
    if (!changes?.length) return reject(failure, 'revision.changes');
    revision = {
      of_case_id: value.of_case_id.trim(),
      feedback_summary: value.feedback_summary.trim(),
      addressed_feedback: addressedFeedback,
      changes,
    };
  }
  const visibility: NmemGovernanceVisibility = raw.visibility === 'shareable' ? 'shareable' : 'private';

  return {
    case_id: String(raw.case_id).trim(),
    title: String(raw.title).trim(),
    scope: String(raw.scope).trim(),
    severity: severity as NmemGovernanceCase['severity'],
    trigger: String(raw.trigger).trim(),
    executive_conclusion: String(raw.executive_conclusion).trim(),
    current_state: String(raw.current_state).trim(),
    visibility,
    comparison: { older, current },
    fact_chain: factChain,
    timeline,
    evidence,
    counterevidence_search: String(raw.counterevidence_search).trim(),
    root_causes: rootCauses,
    risks,
    change_preview: {
      remove: String(change.remove).trim(),
      write: String(change.write).trim(),
      retain: String(change.retain).trim(),
    },
    decision: {
      question: decision.question.trim(),
      options,
      recommended_option: decision.recommended_option.trim(),
      recommendation_reason: decision.recommendation_reason.trim(),
    },
    operations,
    revision,
  };
}
