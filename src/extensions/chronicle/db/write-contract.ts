import { ChronicleInvalidInputError } from './helpers.js';

export interface WriteFieldSpec {
  name: string;
  required?: boolean;
  hostOnly?: boolean;
  literal?: string;
}

const f = (name: string, extra: Omit<WriteFieldSpec, 'name'> = {}): WriteFieldSpec => ({ name, ...extra });
const req = (name: string): WriteFieldSpec => ({ name, required: true });

const UPDATE_FIELDS: readonly WriteFieldSpec[] = [req('id'), req('field'), req('value'), f('reason')];
const DELETE_FIELDS: readonly WriteFieldSpec[] = [req('id'), f('reason')];

export const WRITE_OP_FIELDS: Readonly<Record<string, readonly WriteFieldSpec[]>> = {
  'add-entity': [req('type'), req('canonical_name'), req('display_name'), f('aliases'), f('metadata'), f('rationale')],
  'update-entity': UPDATE_FIELDS,
  'update-fragment': UPDATE_FIELDS,
  'update-pending-topic': UPDATE_FIELDS,
  'update-source-document': UPDATE_FIELDS,
  'update-clarification-request': UPDATE_FIELDS,
  'delete-entity': [req('id'), f('reason'), f('negate', { literal: 'negate' })],
  'delete-fragment': DELETE_FIELDS,
  'add-fragment': [req('raw_text'), f('source_message_ids'), f('conversation_date'), f('source_flags')],
  'add-pending-topic': [
    req('topic'),
    f('context'),
    f('source_fragment_id'),
    f('related_entity_ids'),
    f('related_event_ids'),
    f('priority'),
    f('conversation_date'),
    f('related_targets'),
  ],
  'resolve-pending-topic': [req('id'), f('resolution_fragment_id')],
  'add-clarification-request': [
    req('request_type'),
    req('risk_level'),
    req('question'),
    f('context'),
    req('source_fragment_ids'),
    f('related_entity_ids'),
    f('related_event_ids'),
    f('next_ask_after'),
    f('related_targets'),
    f('proposer_session_id', { hostOnly: true }),
  ],
  'mark-clarification-asked': [req('id'), f('next_ask_after')],
  'resolve-clarification-request': [
    req('id'),
    req('status'),
    f('resolution_fragment_id'),
    f('note'),
    f('caller_session_id', { hostOnly: true }),
    f('preferred_statement_id'),
  ],
  'answer-check-issue': [req('id'), req('revision'), req('choice'), req('operation_id')],
  'apply-check-answer-draft': [req('id'), req('answer_id')],
  'undo-check-answer': [req('id'), f('answer_id')],
  'reopen-check-issue': [req('id')],
  'record-check-assistant-log': [req('id'), req('session_id'), req('reason'), req('turns')],
  'record-check-assistant-said': [req('id'), req('session_id'), req('text')],
  'propose-check-view': [
    req('request_id'),
    req('view'),
    f('caller_session_id', { hostOnly: true }),
    f('caller_kind', { hostOnly: true }),
  ],
  'settle-check-category': [req('label'), req('action'), f('category')],
  'settle-check-side-finding': [req('id'), req('index'), req('action')],
  'set-entity-summary': [
    req('entity_id'),
    req('summary'),
    req('statement_ids'),
    f('session_id', { hostOnly: true }),
    f('model', { hostOnly: true }),
  ],
  'request-entity-summary': [req('entity_id')],
  'commit-draft-version': [
    req('document_key'),
    req('raw_text'),
    req('base_version'),
    f('title'),
    f('classifications'),
    f('source_updated_at'),
    f('fingerprint'),
  ],
  'set-draft-skip': [req('document_key'), req('content_sha256')],
  'clear-draft-skip': [req('document_key')],
  'add-source-document': [
    f('title'),
    f('author'),
    f('publication'),
    f('original_date'),
    req('document_type'),
    req('raw_content'),
    f('summary'),
    f('url'),
    f('related_entity_ids'),
    f('related_event_ids'),
    f('source_fragment_id'),
    f('conversation_date'),
  ],
  'add-compiler-run': [
    f('run_at'),
    f('scan_range'),
    f('fragments_processed'),
    req('outcome'),
    f('reasoning'),
    f('created_request_ids'),
    f('model'),
    f('transcript_path'),
    f('session_id', { hostOnly: true }),
  ],
  'claim-fragment-batches': [f('minutes'), f('limit'), f('session_id', { hostOnly: true })],
  'merge-entity': [req('merged_id'), req('canonical_id'), f('reason')],
  'unmerge-entity': [req('merge_id'), f('reason')],
  'add-entity-negation': [req('name'), f('variants'), req('reason'), f('source_entity_id')],
  'remove-entity-negation': [req('id'), req('reason')],
  'add-statements': [req('statements'), f('rationale'), f('session_id', { hostOnly: true })],
  'retract-statement': [req('id'), req('reason')],
  'restore-statement': [req('id'), req('reason')],
  'set-statement-rank': [req('id'), req('rank'), f('basis_statement_id'), f('basis_clarification_id'), req('reason')],
  'mark-fragment-nothing-to-record': [req('fragment_id'), req('reason'), f('session_id', { hostOnly: true })],
  'add-identity-link': [req('entity_a'), req('entity_b'), req('reason')],
  'resolve-identity-link': [req('id'), req('status'), f('note')],
  'add-occurrence': [req('title'), f('date'), req('statement_ids'), req('reason')],
  'assign-occurrence': [req('statement_ids'), f('occurrence_id'), f('move', { literal: '1' }), req('reason')],
  'set-occurrence-parent': [req('occurrence_id'), f('parent_id'), f('replace', { literal: '1' }), req('reason')],
};

function fieldValueToArg(op: string, spec: WriteFieldSpec, value: unknown): string {
  if (value === null || value === undefined) return '';
  if (spec.literal !== undefined) {
    if (value === true || value === spec.literal) return spec.literal;
    if (value === false || value === '') return '';
    throw new ChronicleInvalidInputError(
      `${op}: field "${spec.name}" must be true or false; got ${JSON.stringify(value)}`,
    );
  }
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function fieldNames(specs: readonly WriteFieldSpec[]): string {
  return specs
    .filter((s) => !s.hostOnly)
    .map((s) => (s.required ? `${s.name}*` : s.name))
    .join(', ');
}

export function argvFromFields(op: string, fields: unknown): string[] {
  const specs = WRITE_OP_FIELDS[op];
  if (!specs) {
    throw new ChronicleInvalidInputError(`${op} does not take named fields; pass its argv (or payload) instead`);
  }
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new ChronicleInvalidInputError(`${op}: fields must be a JSON object keyed by field name`);
  }
  const given = fields as Record<string, unknown>;
  const byName = new Map(specs.map((s, i) => [s.name, { spec: s, index: i }]));
  for (const key of Object.keys(given)) {
    const hit = byName.get(key);
    if (!hit || hit.spec.hostOnly) {
      throw new ChronicleInvalidInputError(
        `${op}: unknown field "${key}". Accepted fields (* = required): ${fieldNames(specs)}`,
      );
    }
  }
  const argv: string[] = [];
  let last = -1;
  specs.forEach((spec, i) => {
    const arg = spec.hostOnly ? '' : fieldValueToArg(op, spec, given[spec.name]);
    if (spec.required && arg === '') {
      throw new ChronicleInvalidInputError(
        `${op}: field "${spec.name}" is required. Accepted fields (* = required): ${fieldNames(specs)}`,
      );
    }
    argv.push(arg);
    if (arg !== '') last = i;
  });
  return argv.slice(0, last + 1);
}

export function assertPositionalArity(op: string, argv: readonly string[]): void {
  const specs = WRITE_OP_FIELDS[op];
  if (!specs || argv.length <= specs.length) return;
  throw new ChronicleInvalidInputError(
    `${op}: got ${argv.length} positional arguments but the op has ${specs.length} fields — a slot has probably shifted. ` +
      `Pass fields={...} by name instead. Accepted fields (* = required): ${fieldNames(specs)}`,
  );
}

export function resolveWriteArgv(op: string, argv: readonly string[] | undefined, fields: unknown): string[] {
  if (fields !== undefined) {
    if (argv && argv.length > 0) {
      throw new ChronicleInvalidInputError(`${op}: pass either fields or argv, not both`);
    }
    return argvFromFields(op, fields);
  }
  const list = [...(argv ?? [])];
  assertPositionalArity(op, list);
  return list;
}

export type ColumnRule =
  | {
      kind: 'enum';
      values: readonly string[];
      synonyms?: Readonly<Record<string, string>>;
      nullable: boolean;
      hint?: string;
    }
  | { kind: 'utc-seconds'; nullable: boolean }
  | { kind: 'date'; nullable: boolean };

export const CLARIFICATION_REQUEST_TYPES = [
  'system_check',
  'correction_target',
  'relation_conflict',
  'date_conflict',
  'ownership_conflict',
  'entity_merge',
  'person_merge',
  'person_name',
  'narrative_conflict',
  'person_gender',
  'source_flag_reclassify',
] as const;

export const COLUMN_RULES: Readonly<Record<string, Readonly<Record<string, ColumnRule>>>> = {
  entities: {
    type: {
      kind: 'enum',
      values: ['person', 'place', 'organization', 'concept', 'group', 'occurrence'],
      nullable: false,
    },
  },
  clarification_requests: {
    status: { kind: 'enum', values: ['open', 'asked', 'resolved', 'user_unknown', 'dismissed'], nullable: false },
    risk_level: { kind: 'enum', values: ['high', 'medium', 'low'], nullable: false },
    request_type: { kind: 'enum', values: CLARIFICATION_REQUEST_TYPES, nullable: false },
    next_ask_after: { kind: 'utc-seconds', nullable: true },
  },
  pending_topics: {
    status: { kind: 'enum', values: ['pending', 'partially_expanded', 'resolved'], nullable: false },
    priority: { kind: 'enum', values: ['high', 'normal', 'low'], nullable: false },
  },
  compiler_runs: {
    run_at: { kind: 'utc-seconds', nullable: false },
    outcome: { kind: 'enum', values: ['clean', 'flagged'], nullable: false },
  },
  auditor_runs: {
    run_at: { kind: 'utc-seconds', nullable: false },
  },
};

export function columnRule(table: string, column: string): ColumnRule | undefined {
  return COLUMN_RULES[table]?.[column];
}

const UTC_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ISO_WITH_ZONE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const DATE_VALUE = /^\d{4}(-\d{2}(-\d{2})?)?$/;

export function toUtcSeconds(value: string): string | null {
  const trimmed = value.trim();
  if (UTC_SECONDS.test(trimmed)) return trimmed;
  if (!ISO_WITH_ZONE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function preview(value: string): string {
  return value.length > 40 ? `${JSON.stringify(value.slice(0, 40))}… (${value.length} chars)` : JSON.stringify(value);
}

export function normalizeColumnValue(table: string, column: string, raw: string | null | undefined): string | null {
  const rule = columnRule(table, column);
  const value = raw === null || raw === undefined ? '' : raw.trim();
  if (!rule) return raw ?? null;
  const field = `${table}.${column}`;
  if (value === '') {
    if (rule.nullable) return null;
    const allowed = rule.kind === 'enum' ? ` Allowed: ${rule.values.join(', ')}` : '';
    throw new ChronicleInvalidInputError(`${field} is required and cannot be empty.${allowed}`);
  }
  switch (rule.kind) {
    case 'enum': {
      const lowered = value.toLowerCase();
      if ((rule.values as readonly string[]).includes(lowered)) return lowered;
      const mapped = rule.synonyms?.[lowered];
      if (mapped) return mapped;
      const hint = rule.hint ? ` (${rule.hint})` : '';
      throw new ChronicleInvalidInputError(
        `${field} must be one of ${rule.values.join(', ')}; got ${preview(value)}${hint}. ` +
          'If this text belongs to another field, pass the call with named fields.',
      );
    }
    case 'utc-seconds': {
      const utc = toUtcSeconds(value);
      if (utc) return utc;
      throw new ChronicleInvalidInputError(
        `${field} must be a UTC timestamp YYYY-MM-DDTHH:MM:SSZ (an ISO time with an explicit offset is converted); got ${preview(value)}`,
      );
    }
    case 'date': {
      if (DATE_VALUE.test(value)) return value;
      throw new ChronicleInvalidInputError(
        `${field} must be a date YYYY-MM-DD, YYYY-MM or YYYY; got ${preview(value)}. Put free-form wording in date_text.`,
      );
    }
  }
}
