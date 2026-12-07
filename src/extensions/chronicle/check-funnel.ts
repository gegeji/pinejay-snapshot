import type { Database } from 'better-sqlite3';

import type { HostModelCapabilities, HostModelTurnRequest } from '../../shared/contracts/host-capabilities.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import {
  ASK_GATE_PROMPT,
  ASK_GATE_SCHEMA,
  ENTITY_PROMPT,
  ENTITY_SCHEMA,
  PROPOSE_PROMPT,
  PROPOSE_SCHEMA,
  REVIEW_PROMPT,
  REVIEW_SCHEMA,
  SCREEN_PROMPT,
  SCREEN_SCHEMA,
} from './check-funnel-prompts.js';
import { applySystemFix, planRun, requestRow, type RequestRow } from './db/check-answers.js';
import { parsePlanSteps, planBasis, tryPlan, type PlanLine, type PlanStep } from './db/check-plan.js';
import {
  addSuspects,
  autofixState,
  budgetAllows,
  callBudget,
  claimSuspect,
  DEFAULT_AUTOFIX_DAILY,
  deferCoverage,
  deferSuspect,
  dueTargets,
  ENTITY_MAX_STATEMENTS,
  failCoverage,
  failSuspect,
  ids,
  isTransientError,
  localDayBounds,
  markCovered,
  MAX_ATTEMPTS,
  recordCall,
  recoverLeases,
  settleSuspect,
  suspectRow,
  TIER_BACKLOG,
  TIER_NEW,
  type CallRecord,
  type CoverageTarget,
  type NewSuspect,
  type SuspectRow,
} from './db/check-suspects.js';
import {
  checkViewCatalogue,
  neighbourFragments,
  profileText,
  relatedStatements,
  relatedStatementText,
  requestContextText,
  surroundingsText,
} from './db/check-view-context.js';
import { storeHostCheckView } from './db/check-views.js';
import { getWritableDb } from './db/connection.js';
import { addClarificationRequest } from './db/writes-topics.js';
import { scanRules } from './rule-scan.js';

export const CHECK_GROUP_ID = 'chronicle_check';
export const CHECK_ACTOR = 'chronicle-check';
export const SCREEN_MODEL = 'claude-sonnet-5-5';
export const PROPOSE_MODEL = 'claude-opus-5-5';
export const DEFAULT_REVIEW_MODEL = 'gpt-6.1-sol';
export const DEFAULT_DAILY_CALLS = 600;
export const SAMPLE_RATE = 0.02;
export const SCREEN_MAX_PROFILES = 20;
export const TICK_MS = 30_000;
export const RULES_EVERY_MS = 60 * 60_000;
export const STALL_MS = 5 * 60_000;
export const TURN_TIMEOUT_MS = 20 * 60_000;
export const ENTITY_EVERY = 4;

/** Thrown only by the model call itself when its channel is rate-limited or unreachable. */
export class ChannelUnavailable extends Error {}
export const COOLDOWN_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;

const AUTOFIX_OPS = new Set(['retract', 'rewrite', 'alias']);
const AUTOFIX_FIELDS = new Set([
  'content',
  'holder_id',
  'valid_from',
  'valid_to',
  'time_text',
  'hedged',
  'ended',
  'subject_as',
  'object_as',
  'subject_id',
  'object_id',
]);
const AUTOFIX_ATTRIBUTES = new Set([
  'member_of',
  'lives_in',
  'studied_at',
  'works_at',
  'occupation',
  'located_in',
  'fulfills',
]);
const ASPECT_CATEGORY: Record<string, string> = {
  holder: 'wrong_holder',
  time: 'date',
  unsupported: 'unsupported',
  content: 'unsupported',
  contradiction: 'contradiction',
  correction: 'contradiction',
  identity: 'same_person',
  reference: 'who',
  sample: 'unsupported',
};
const ASPECT_LABEL: Record<string, string> = {
  holder: '持有人',
  time: '时间',
  unsupported: '无依据',
  content: '内容走样',
  contradiction: '矛盾',
  correction: '事后更正',
  identity: '身份',
  reference: '指称',
  sample: '随机抽检',
};

export interface CheckSettings {
  dailyCalls: number;
  autofixOff: boolean;
  autofixDaily: number;
  reviewModel: string;
}

let readSetting: (key: string) => string | undefined = () => undefined;

export function setCheckSettingReader(read: (key: string) => string | undefined): void {
  readSetting = read;
}

function intSetting(key: string, fallback: number): number {
  const raw = readSetting(key)?.trim();
  return raw && /^\d+$/.test(raw) ? Number(raw) : fallback;
}

export function checkSettings(): CheckSettings {
  return {
    dailyCalls: intSetting('CHRONICLE_CHECK_DAILY_LIMIT', DEFAULT_DAILY_CALLS),
    autofixOff: (readSetting('CHRONICLE_CHECK_AUTOFIX') ?? '').trim().toLowerCase() === 'off',
    autofixDaily: intSetting('CHRONICLE_CHECK_AUTOFIX_DAILY', DEFAULT_AUTOFIX_DAILY),
    reviewModel: readSetting('CHRONICLE_CHECK_REVIEW_MODEL')?.trim() || DEFAULT_REVIEW_MODEL,
  };
}

export function currentAutofixState(db: Database, s: CheckSettings = checkSettings()) {
  return autofixState(db, { envOff: s.autofixOff, dailyLimit: s.autofixDaily });
}

type Lane = 'claude' | 'codex';

interface StageResult {
  ran: boolean;
}

const statementSelect = `
  SELECT s.id, s.fragment_id, s.said_at, subj.display_name AS subject, s.kind, s.attribute, obj.display_name AS object,
         s.value, s.content, h.display_name AS holder, s.hedged, s.valid_from, s.valid_to, s.time_text
    FROM statements s
    JOIN entities subj ON subj.id = s.subject_id
    LEFT JOIN entities obj ON obj.id = s.object_id
    LEFT JOIN entities h ON h.id = s.holder_id`;

type StatementBrief = Record<string, unknown> & { id: number; fragment_id: number };

function compact(rows: StatementBrief[], drop: readonly string[]): Array<Record<string, unknown>> {
  return rows.map((r) =>
    Object.fromEntries(
      Object.entries(r).filter(([k, v]) => !drop.includes(k) && v !== null && v !== '' && !(k === 'hedged' && v === 0)),
    ),
  );
}

export function screenMaterial(db: Database, fragmentId: number) {
  const f = db.prepare('SELECT id, raw_text, conversation_date FROM fragments WHERE id = ?').get(fragmentId) as
    { id: number; raw_text: string; conversation_date: string | null } | undefined;
  if (!f) return null;
  const rows = db
    .prepare(`${statementSelect} WHERE s.fragment_id = ? AND s.retracted_at IS NULL ORDER BY s.id`)
    .all(fragmentId) as StatementBrief[];
  const people = db
    .prepare(
      `SELECT DISTINCT e FROM (SELECT subject_id AS e FROM statements WHERE fragment_id = $f AND retracted_at IS NULL
         UNION SELECT object_id FROM statements WHERE fragment_id = $f AND retracted_at IS NULL
         UNION SELECT holder_id FROM statements WHERE fragment_id = $f AND retracted_at IS NULL)
        WHERE e IS NOT NULL AND e <> 1 LIMIT ${SCREEN_MAX_PROFILES}`,
    )
    .all({ f: fragmentId }) as Array<{ e: number }>;
  const near = neighbourFragments(db, [fragmentId]);
  const related = relatedStatements(
    db,
    rows.map((r) => r.id),
    [fragmentId],
    near.map((n) => n.id),
  );
  return {
    ids: rows.map((r) => r.id),
    text: JSON.stringify({
      conversation_date: f.conversation_date,
      fragment: f.raw_text,
      statements: compact(rows, ['fragment_id', 'said_at']),
      profiles: people.map((p) => profileText(db, p.e)).filter((t): t is string => t !== null),
      neighbours: near.map((n) => ({ id: n.id, position: n.position, text: n.text })),
      related: relatedStatementText(db, related),
    }),
  };
}

export const ENTITY_WINDOW_OVERLAP = 20;

export function entityMaterial(db: Database, entityId: number) {
  const e = db.prepare('SELECT id, display_name FROM entities WHERE id = ?').get(entityId) as
    { id: number; display_name: string } | undefined;
  if (!e) return null;
  const rows = db
    .prepare(
      `${statementSelect} WHERE (s.subject_id = ? OR s.object_id = ?) AND s.retracted_at IS NULL
        ORDER BY s.said_at, s.id`,
    )
    .all(entityId, entityId) as StatementBrief[];
  const windows: StatementBrief[][] = [];
  const step = ENTITY_MAX_STATEMENTS - ENTITY_WINDOW_OVERLAP;
  for (let start = 0; start === 0 || start + ENTITY_WINDOW_OVERLAP < rows.length; start += step)
    windows.push(rows.slice(start, start + ENTITY_MAX_STATEMENTS));
  return {
    rows,
    windows: windows.map((w) =>
      JSON.stringify({ entity: { id: e.id, name: e.display_name }, statements: compact(w, ['fragment_id']) }),
    ),
  };
}

function phantomRow(db: Database, s: SuspectRow, question: string): RequestRow {
  const sids = ids(s.statement_ids);
  const fragments = new Set<number>(s.fragment_id ? [s.fragment_id] : []);
  for (const sid of sids) {
    const r = db.prepare('SELECT fragment_id FROM statements WHERE id = ?').get(sid) as
      { fragment_id: number } | undefined;
    if (r) fragments.add(r.fragment_id);
  }
  if (fragments.size === 0)
    for (const eid of ids(s.entity_ids)) {
      const r = db
        .prepare('SELECT fragment_id FROM statements WHERE subject_id = ? AND retracted_at IS NULL ORDER BY id LIMIT 1')
        .get(eid) as { fragment_id: number } | undefined;
      if (r) fragments.add(r.fragment_id);
    }
  return {
    id: 0,
    request_type: 'system_check',
    status: 'open',
    question,
    context: JSON.stringify({ statement_ids: sids, suspect_id: s.id, aspect: s.aspect }),
    source_fragment_ids: JSON.stringify([...fragments].sort((a, b) => a - b)),
    related_entity_ids: JSON.stringify(ids(s.entity_ids)),
    resolution_note: null,
  };
}

function suspectQuestion(s: Pick<SuspectRow, 'aspect' | 'note'>): string {
  return `${ASPECT_LABEL[s.aspect] ?? s.aspect}：${s.note}`;
}

function statementContents(db: Database, sids: number[]): string[] {
  return sids
    .map(
      (id) =>
        (db.prepare('SELECT content FROM statements WHERE id = ?').get(id) as { content: string } | undefined)?.content,
    )
    .filter((c): c is string => typeof c === 'string');
}

/** The question the user reads. The suspect note is model-to-model text and never reaches the user. */
export function userQuestion(db: Database, s: Pick<SuspectRow, 'statement_ids'>, proposed?: unknown): string {
  if (typeof proposed === 'string' && proposed.trim()) return proposed.trim().slice(0, 400);
  const contents = statementContents(db, ids(s.statement_ids));
  if (contents.length === 1) return `这条记录对吗？「${contents[0]!.slice(0, 160)}」`;
  if (contents.length > 1) return `这几条记录对吗？${contents.map((c) => `「${c.slice(0, 80)}」`).join('')}`;
  return '这里的记录对吗？';
}

function viewQuestion(view: Record<string, unknown>): string | null {
  const blocks = Array.isArray(view.blocks) ? (view.blocks as Array<Record<string, unknown>>) : [];
  const q = blocks.find((b) => b.kind === 'question' && typeof b.text === 'string');
  return q ? String(q.text).trim() || null : null;
}

function anyRetracted(db: Database, sids: number[]): boolean {
  if (sids.length === 0) return false;
  return (
    db
      .prepare(
        `SELECT 1 FROM statements WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
          AND retracted_at IS NOT NULL LIMIT 1`,
      )
      .get(JSON.stringify(sids)) !== undefined
  );
}

const ENTITY_REF_FIELDS = new Set(['holder_id', 'subject_id', 'object_id']);

export function stepChanges(db: Database, steps: PlanStep[]) {
  const name = (v: unknown) => {
    if (v === 'unknown') return '（不明）';
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0) return v ?? null;
    const e = db.prepare('SELECT display_name FROM entities WHERE id = ?').get(n) as
      { display_name: string } | undefined;
    return e ? `${e.display_name}#${n}` : `#${n}`;
  };
  const out: Array<Record<string, unknown>> = [];
  for (const step of steps) {
    if (step.op !== 'rewrite') continue;
    const row = db.prepare('SELECT * FROM statements WHERE id = ?').get(step.statement) as
      Record<string, unknown> | undefined;
    if (!row) continue;
    for (const [field, after] of Object.entries(step.set)) {
      const before = row[field] ?? null;
      out.push({
        statement: step.statement,
        field,
        before: ENTITY_REF_FIELDS.has(field) ? name(before) : before,
        after: ENTITY_REF_FIELDS.has(field) ? name(after) : after,
      });
    }
  }
  return out;
}

function stepKey(step: PlanStep): string | null {
  if (step.op === 'rewrite' || step.op === 'retract') return `statement:${step.statement}`;
  if (step.op === 'alias') return `alias:${String(step.entity)}:${step.attribute}:${String(step.value)}`;
  return null;
}

export function withoutUndone(db: Database, steps: PlanStep[]): { kept: PlanStep[]; dropped: PlanStep[] } {
  const undone = new Set<string>();
  const rows = db
    .prepare(
      `SELECT plan FROM clarification_answers WHERE choice = 'autofix' AND state = 'undone' AND json_valid(plan)`,
    )
    .all() as Array<{ plan: string }>;
  for (const r of rows)
    for (const step of parsePlanSteps((JSON.parse(r.plan) as { steps?: unknown }).steps ?? [])) {
      const key = stepKey(step);
      if (key) undone.add(key);
    }
  const kept: PlanStep[] = [];
  const dropped: PlanStep[] = [];
  for (const step of steps) {
    const key = stepKey(step);
    (key && undone.has(key) ? dropped : kept).push(step);
  }
  return { kept, dropped };
}

export function autofixBlockers(db: Database, steps: PlanStep[]): string[] {
  const out: string[] = [];
  const statements = new Set<number>();
  const entities = new Set<number>();
  for (const step of steps) {
    if (!AUTOFIX_OPS.has(step.op)) {
      out.push(`op:${step.op}`);
      continue;
    }
    if (step.op === 'retract') statements.add(step.statement);
    if (step.op === 'rewrite') {
      statements.add(step.statement);
      for (const [k, v] of Object.entries(step.set)) {
        if (!AUTOFIX_FIELDS.has(k)) out.push(`field:${k}`);
        if (ENTITY_REF_FIELDS.has(k) && Number.isSafeInteger(Number(v))) entities.add(Number(v));
      }
    }
    if (step.op === 'alias') {
      if (step.attribute !== 'misheard_as') out.push(`alias:${step.attribute}`);
      if (typeof step.entity === 'number') entities.add(step.entity);
    }
  }
  for (const sid of statements) {
    const s = db.prepare('SELECT attribute, subject_id, object_id, holder_id FROM statements WHERE id = ?').get(sid) as
      { attribute: string | null; subject_id: number; object_id: number | null; holder_id: number | null } | undefined;
    if (!s) continue;
    if (s.attribute !== null && !AUTOFIX_ATTRIBUTES.has(s.attribute)) out.push(`attribute:${s.attribute}`);
    for (const e of [s.subject_id, s.object_id, s.holder_id]) if (e !== null) entities.add(e);
    const chained = db
      .prepare(
        `SELECT 1 FROM statement_links WHERE kind IN ('corrects','contradicts') AND (from_id = $id OR to_id = $id)
         UNION ALL SELECT 1 FROM statement_rank_changes WHERE statement_id = $id OR basis_statement_id = $id LIMIT 1`,
      )
      .get({ id: sid });
    if (chained) out.push(`chain:${sid}`);
    const asked = db
      .prepare(
        `SELECT 1 FROM clarification_requests q
          WHERE q.status IN ('open','asked') AND json_valid(q.context)
            AND (CAST(json_extract(q.context, '$.statement_id') AS INTEGER) = $id
              OR (json_type(q.context, '$.statement_ids') = 'array'
                  AND EXISTS (SELECT 1 FROM json_each(q.context, '$.statement_ids') j WHERE CAST(j.value AS INTEGER) = $id)))
          LIMIT 1`,
      )
      .get({ id: sid });
    if (asked) out.push(`open_request:${sid}`);
  }
  for (const eid of entities) {
    const pending = db
      .prepare(
        `SELECT 1 FROM entity_identity_links WHERE status = 'pending' AND (entity_a = ? OR entity_b = ?) LIMIT 1`,
      )
      .get(eid, eid);
    if (pending) out.push(`identity_pending:${eid}`);
  }
  return out;
}

export function templateView(
  db: Database,
  s: Pick<SuspectRow, 'aspect' | 'statement_ids'>,
  opts: { steps: PlanStep[] | null; tendency: string | null; question?: string | null },
): Record<string, unknown> {
  const sids = ids(s.statement_ids);
  const options: Array<Record<string, unknown>> = [];
  if (opts.steps)
    options.push({ id: 'a', label: '按系统的改法改', consequence: '写入下面的改动清单', steps: opts.steps });
  if (sids.length > 0) {
    options.push({
      id: 'b',
      label: sids.length === 1 ? '原样没错' : '这几条都没错',
      consequence: '保留原样，标为已确认',
      steps: sids.map((id) => ({ op: 'confirm', statement: id })),
    });
    if (sids.length === 1)
      options.push({
        id: 'c',
        label: '撤回这条',
        consequence: '这条陈述不再算数',
        steps: [{ op: 'retract', statement: sids[0] }],
      });
  }
  options.push({
    id: 'z',
    label: '我也不清楚',
    consequence: '保留原样，不再问',
    steps: [{ op: 'close', how: 'unknown' }],
  });
  return {
    category: ASPECT_CATEGORY[s.aspect] ?? 'unsupported',
    object_title: (statementContents(db, sids)[0] ?? '这条记录').slice(0, 120),
    tendency: opts.tendency,
    blocks: [
      { kind: 'question', text: userQuestion(db, s, opts.question) },
      { kind: 'choice', id: 'main', ...(opts.steps ? { recommended: 'a' } : {}), options },
    ],
  };
}

interface Proposal {
  verdict: 'fine' | 'fix' | 'ask';
  reason: string;
  question?: string;
  steps?: PlanStep[];
  lines?: PlanLine[];
  changes?: Array<Record<string, unknown>>;
  basis?: string;
  blockers?: string[];
  view?: Record<string, unknown>;
}

interface Review {
  agree: boolean;
  needsUser?: boolean;
  holds?: boolean;
  reason: string;
  model: string;
}

export class CheckFunnel {
  private readonly stopped = new AbortController();
  private readonly busy: Record<Lane, boolean> = { claude: false, codex: false };
  private readonly cooldown: Record<Lane, { until: number; step: number }> = {
    claude: { until: 0, step: 0 },
    codex: { until: 0, step: 0 },
  };
  private lastRules = 0;

  constructor(
    private readonly deps: {
      models: HostModelCapabilities;
      settings?: () => CheckSettings;
      random?: () => number;
      now?: () => number;
    },
  ) {}

  private settings(): CheckSettings {
    return (this.deps.settings ?? checkSettings)();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  stop(): void {
    this.stopped.abort();
  }

  async tick(): Promise<void> {
    const db = getWritableDb();
    recoverLeases(db, this.now());
    if (this.now() - this.lastRules >= RULES_EVERY_MS) {
      this.lastRules = this.now();
      this.runRules(db);
    }
    this.releaseHeld(db);
    const lanes: Array<Promise<unknown>> = [];
    if (!this.busy.claude) lanes.push(this.runLane('claude', () => this.claudeStep(db)));
    if (!this.busy.codex) lanes.push(this.runLane('codex', () => this.reviewStep(db)));
    await Promise.all(lanes);
  }

  private async runLane(lane: Lane, step: () => Promise<StageResult>): Promise<void> {
    this.busy[lane] = true;
    try {
      while (!this.stopped.signal.aborted) {
        const r = await step();
        if (!r.ran) break;
      }
    } catch (err) {
      log.warn('chronicle check lane failed', { lane, err });
    } finally {
      this.busy[lane] = false;
    }
  }

  runRules(db: Database): number {
    const added = addSuspects(db, scanRules(db), this.now());
    if (added.length > 0) log.info('chronicle check rules', { added: added.length });
    return added.length;
  }

  private allows(db: Database, tier: number): boolean {
    return budgetAllows(callBudget(db, this.settings().dailyCalls, new Date(this.now())), tier);
  }

  /** True while a lane waits out a rate limit or an outage of its model channel. */
  coolingDown(lane: Lane): boolean {
    return this.now() < this.cooldown[lane].until;
  }

  private coolDown(lane: Lane): number {
    const c = this.cooldown[lane];
    c.until = this.now() + COOLDOWN_MS[Math.min(c.step, COOLDOWN_MS.length - 1)]!;
    c.step += 1;
    return c.until;
  }

  private retryAt(lane: Lane): number {
    return Math.max(this.cooldown[lane].until, this.now() + COOLDOWN_MS[0]);
  }

  /** Whether the backlog's turn goes to an entity scan: one call in ENTITY_EVERY + 1 today, so entities never starve. */
  private entityTurn(db: Database): boolean {
    const { from, to } = localDayBounds(new Date(this.now()));
    const n = (stage: string) =>
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM check_calls WHERE stage = ? AND tier = ? AND started_at >= ? AND started_at < ?`,
          )
          .get(stage, TIER_BACKLOG, from, to) as { n: number }
      ).n;
    return n('entity') * ENTITY_EVERY < n('screen');
  }

  async claudeStep(db: Database): Promise<StageResult> {
    if (this.settings().dailyCalls <= 0 || this.coolingDown('claude')) return { ran: false };
    for (const tier of [0, TIER_NEW, TIER_BACKLOG]) {
      if (!this.allows(db, tier)) continue;
      const suspect = claimSuspect(db, 'open', tier, this.now());
      if (suspect) return { ran: await this.propose(db, suspect) };
      const fragment = dueTargets(db, 'fragment', tier, 1, this.now()).find((t) => t.tier === tier);
      const entity = tier === TIER_BACKLOG ? dueTargets(db, 'entity', TIER_BACKLOG, 1, this.now())[0] : undefined;
      if (entity && (!fragment || this.entityTurn(db))) return { ran: await this.scanEntity(db, entity) };
      if (fragment) return { ran: await this.screen(db, fragment) };
    }
    return { ran: false };
  }

  private async turn(
    db: Database,
    stage: CallRecord['stage'],
    target: string,
    tier: number,
    request: Omit<HostModelTurnRequest, 'timeoutMs' | 'signal' | 'idleTimeoutMs'>,
  ): Promise<unknown> {
    const call: CallRecord = {
      stage,
      target,
      model: request.model,
      tier,
      startedAt: this.now(),
      durationMs: 0,
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      maxIdleMs: null,
      ok: false,
      error: null,
    };
    try {
      const out = await this.deps.models.structuredTurn(CHECK_GROUP_ID, {
        ...request,
        timeoutMs: TURN_TIMEOUT_MS,
        idleTimeoutMs: STALL_MS,
        signal: this.stopped.signal,
        onMaxIdleMs: (ms) => {
          call.maxIdleMs = ms;
        },
        onUsage: (u) => {
          call.inputTokens = u.inputTokens;
          call.outputTokens = u.outputTokens;
          call.reasoningTokens = u.reasoningOutputTokens;
        },
      });
      call.ok = true;
      this.cooldown[request.runtime === 'codex' ? 'codex' : 'claude'].step = 0;
      return out;
    } catch (err) {
      call.error = err instanceof Error ? err.message : String(err);
      if (!this.stopped.signal.aborted && isTransientError(err)) {
        this.coolDown(request.runtime === 'codex' ? 'codex' : 'claude');
        throw new ChannelUnavailable(call.error);
      }
      throw err;
    } finally {
      call.durationMs = this.now() - call.startedAt;
      recordCall(db, call);
    }
  }

  async screen(db: Database, target: CoverageTarget): Promise<boolean> {
    const material = screenMaterial(db, target.targetId);
    if (!material) return false;
    try {
      const out = (await this.turn(db, 'screen', `fragment:${target.targetId}`, target.tier, {
        label: 'chronicle check screen',
        runtime: 'claude',
        model: SCREEN_MODEL,
        reasoningEffort: 'low',
        prompt: `${SCREEN_PROMPT}\n\n材料：\n${material.text}`,
        schema: SCREEN_SCHEMA as unknown as Record<string, unknown>,
      })) as { ok_ids?: unknown; suspects?: unknown };
      const known = new Set(material.ids);
      const okIds = (Array.isArray(out.ok_ids) ? out.ok_ids : []).map(Number).filter((n) => known.has(n));
      const flagged = (Array.isArray(out.suspects) ? out.suspects : [])
        .map((x) => x as { id?: unknown; aspect?: unknown; note?: unknown })
        .filter((x) => known.has(Number(x.id)));
      const answered = new Set([...okIds, ...flagged.map((x) => Number(x.id))]);
      const missing = material.ids.filter((id) => !answered.has(id));
      if (missing.length > 0) throw new Error(`screen left out statements ${missing.join(',')}`);
      const random = this.deps.random ?? Math.random;
      const suspects: NewSuspect[] = [
        ...flagged.map((x) => ({
          source: 'screen' as const,
          tier: target.tier,
          fragmentId: target.targetId,
          statementIds: [Number(x.id)],
          aspect: String(x.aspect ?? 'content'),
          note: String(x.note ?? ''),
        })),
        ...okIds
          .filter(() => random() < SAMPLE_RATE)
          .map((id) => ({
            source: 'sample' as const,
            rule: 'sample',
            tier: TIER_BACKLOG,
            fragmentId: target.targetId,
            statementIds: [id],
            aspect: 'sample',
            note: '初筛判为正常，随机抽检',
          })),
      ];
      db.transaction(() => {
        addSuspects(db, suspects, this.now());
        markCovered(
          db,
          'fragment',
          target.targetId,
          target.basis,
          { ok: okIds.length, suspects: flagged.length },
          this.now(),
        );
      })();
      return true;
    } catch (err) {
      if (this.stopped.signal.aborted) return false;
      if (err instanceof ChannelUnavailable) {
        deferCoverage(db, 'fragment', target.targetId, this.retryAt('claude'));
        return false;
      }
      const attempts = failCoverage(db, 'fragment', target.targetId, this.now());
      if (attempts >= MAX_ATTEMPTS) this.failed('fragment', target.targetId, err);
      return true;
    }
  }

  async scanEntity(db: Database, target: CoverageTarget): Promise<boolean> {
    const material = entityMaterial(db, target.targetId);
    if (!material) return false;
    try {
      const found: unknown[] = [];
      for (const [i, text] of material.windows.entries()) {
        if (i > 0 && !this.allows(db, target.tier)) return false;
        const out = (await this.turn(db, 'entity', `entity:${target.targetId}`, target.tier, {
          label: 'chronicle check entity',
          runtime: 'claude',
          model: SCREEN_MODEL,
          reasoningEffort: 'medium',
          prompt: `${ENTITY_PROMPT}\n\n材料：\n${text}`,
          schema: ENTITY_SCHEMA as unknown as Record<string, unknown>,
        })) as { suspects?: unknown };
        if (Array.isArray(out.suspects)) found.push(...out.suspects);
      }
      const fragmentOf = new Map(material.rows.map((r) => [r.id, r.fragment_id]));
      const suspects: NewSuspect[] = found
        .map((x) => x as { ids?: unknown; aspect?: unknown; note?: unknown })
        .map((x) => ({
          sids: (Array.isArray(x.ids) ? x.ids : []).map(Number).filter((n) => fragmentOf.has(n)),
          aspect: String(x.aspect ?? 'contradiction'),
          note: String(x.note ?? ''),
        }))
        .filter((x) => x.sids.length > 0)
        .map((x) => ({
          source: 'entity' as const,
          tier: target.tier,
          fragmentId: fragmentOf.get(x.sids[0]!) ?? null,
          statementIds: x.sids,
          entityIds: [target.targetId],
          aspect: x.aspect,
          note: x.note,
        }));
      db.transaction(() => {
        addSuspects(db, suspects, this.now());
        markCovered(db, 'entity', target.targetId, target.basis, { ok: 0, suspects: suspects.length }, this.now());
      })();
      return true;
    } catch (err) {
      if (this.stopped.signal.aborted) return false;
      if (err instanceof ChannelUnavailable) {
        deferCoverage(db, 'entity', target.targetId, this.retryAt('claude'));
        return false;
      }
      const attempts = failCoverage(db, 'entity', target.targetId, this.now());
      if (attempts >= MAX_ATTEMPTS) this.failed('entity', target.targetId, err);
      return true;
    }
  }

  async propose(db: Database, s: SuspectRow): Promise<boolean> {
    const sids = ids(s.statement_ids);
    if (anyRetracted(db, sids)) {
      settleSuspect(db, s.id, { state: 'stale' }, this.now());
      return true;
    }
    const row = phantomRow(db, s, suspectQuestion(s));
    try {
      const context = this.material(db, s, row, `## 疑点 #${s.id}（${s.source}）`);
      const out = (await this.turn(db, 'propose', `suspect:${s.id}`, s.tier, {
        label: 'chronicle check propose',
        runtime: 'claude',
        model: PROPOSE_MODEL,
        reasoningEffort: 'medium',
        prompt: `${PROPOSE_PROMPT}\n\n${checkViewCatalogue(db)}\n\n${context}`,
        schema: PROPOSE_SCHEMA as unknown as Record<string, unknown>,
      })) as { verdict?: unknown; reason?: unknown; question?: unknown; steps?: unknown; view?: unknown };
      const reason = String(out.reason ?? '').slice(0, 2000);
      const question =
        typeof out.question === 'string' && out.question.trim() ? out.question.trim().slice(0, 400) : undefined;
      if (anyRetracted(db, sids)) {
        settleSuspect(db, s.id, { state: 'stale' }, this.now());
        return true;
      }
      if (out.verdict === 'fine') {
        settleSuspect(db, s.id, { state: 'cleared', proposal: { verdict: 'fine', reason } }, this.now());
        return true;
      }
      if (out.verdict === 'fix') {
        const { kept: steps, dropped } = withoutUndone(db, parsePlanSteps(out.steps));
        if (dropped.length > 0 && steps.length === 0) {
          settleSuspect(
            db,
            s.id,
            { state: 'cleared', proposal: { verdict: 'fix', reason, steps: [], blockers: dropped.map(undoneBlocker) } },
            this.now(),
          );
          return true;
        }
        const lines = tryPlan(db, steps, planRun(db, row, '', CHECK_ACTOR, null));
        const proposal: Proposal = {
          verdict: 'fix',
          reason,
          ...(question ? { question } : {}),
          steps,
          lines,
          changes: stepChanges(db, steps),
          basis: planBasis(db, steps, null),
          blockers: autofixBlockers(db, steps),
        };
        if (proposal.blockers!.length > 0) {
          this.ask(db, s, proposal, templateView(db, s, { steps, tendency: reason.slice(0, 120), question }));
          return true;
        }
        settleSuspect(db, s.id, { state: 'review', proposal }, this.now());
        return true;
      }
      const view = out.view && typeof out.view === 'object' ? (out.view as Record<string, unknown>) : null;
      settleSuspect(
        db,
        s.id,
        {
          state: 'review',
          proposal: { verdict: 'ask', reason, ...(question ? { question } : {}), ...(view ? { view } : {}) },
        },
        this.now(),
      );
      return true;
    } catch (err) {
      if (this.stopped.signal.aborted) {
        settleSuspect(db, s.id, { state: 'open' });
        return false;
      }
      if (err instanceof ChannelUnavailable) {
        deferSuspect(db, s.id, 'open', errorText(err), this.retryAt('claude'));
        return false;
      }
      if (failSuspect(db, s.id, 'open', errorText(err), this.now()) === 'failed') this.failed('suspect', s.id, err);
      return true;
    }
  }

  async reviewStep(db: Database): Promise<StageResult> {
    if (this.settings().dailyCalls <= 0 || this.coolingDown('codex')) return { ran: false };
    for (const tier of [0, TIER_NEW, TIER_BACKLOG]) {
      if (!this.allows(db, tier)) continue;
      const s = claimSuspect(db, 'review', tier, this.now());
      if (s) return { ran: await this.review(db, s) };
    }
    return { ran: false };
  }

  async review(db: Database, s: SuspectRow): Promise<boolean> {
    const proposal = JSON.parse(s.proposal ?? '{}') as Proposal;
    if (proposal.verdict === 'ask') return this.askGate(db, s, proposal);
    const steps = parsePlanSteps(proposal.steps);
    if (anyRetracted(db, ids(s.statement_ids)) || planBasis(db, steps, null) !== proposal.basis) {
      db.prepare(`UPDATE check_suspects SET state = 'open', proposal = NULL, lease_until = NULL WHERE id = ?`).run(
        s.id,
      );
      return true;
    }
    const model = this.settings().reviewModel;
    try {
      const row = phantomRow(db, s, '');
      const context = this.material(db, s, row, `## 待复核的改动 #${s.id}`);
      const out = (await this.turn(db, 'review', `suspect:${s.id}`, s.tier, {
        label: 'chronicle check review',
        runtime: 'codex',
        model,
        reasoningEffort: 'medium',
        prompt: [
          REVIEW_PROMPT,
          context,
          `### 提案员的理由\n${proposal.reason}`,
          `### 拟的改动（原语）\n${JSON.stringify(steps)}`,
          `### Host 试写后的实际改动\n${JSON.stringify(proposal.lines ?? [])}`,
          `### 字段的前后值\n${JSON.stringify(proposal.changes ?? [])}`,
        ].join('\n\n'),
        schema: REVIEW_SCHEMA as unknown as Record<string, unknown>,
      })) as { agree?: unknown; needs_user?: unknown; reason?: unknown };
      const review: Review = {
        agree: out.agree === true,
        needsUser: out.needs_user === true,
        reason: String(out.reason ?? '').slice(0, 2000),
        model,
      };
      if (!review.agree && !review.needsUser) {
        settleSuspect(db, s.id, { state: 'cleared', review }, this.now());
        return true;
      }
      if (!review.agree) {
        this.ask(
          db,
          s,
          proposal,
          templateView(db, s, {
            steps,
            tendency: `复核不同意：${review.reason}`.slice(0, 120),
            question: proposal.question,
          }),
          review,
        );
        return true;
      }
      settleSuspect(db, s.id, { state: 'held', review }, this.now());
      this.applyHeld(db, s.id);
      return true;
    } catch (err) {
      if (this.stopped.signal.aborted) {
        settleSuspect(db, s.id, { state: 'review' });
        return false;
      }
      if (err instanceof ChannelUnavailable) {
        deferSuspect(db, s.id, 'review', errorText(err), this.retryAt('codex'));
        return false;
      }
      if (failSuspect(db, s.id, 'review', errorText(err), this.now()) === 'failed') this.failed('suspect', s.id, err);
      return true;
    }
  }

  async askGate(db: Database, s: SuspectRow, proposal: Proposal): Promise<boolean> {
    if (anyRetracted(db, ids(s.statement_ids))) {
      settleSuspect(db, s.id, { state: 'stale' }, this.now());
      return true;
    }
    const model = this.settings().reviewModel;
    const view = proposal.view ?? templateView(db, s, { steps: null, tendency: null, question: proposal.question });
    try {
      const context = this.material(db, s, phantomRow(db, s, suspectQuestion(s)), `## 拟问用户的疑点 #${s.id}`);
      const out = (await this.turn(db, 'review', `suspect:${s.id}`, s.tier, {
        label: 'chronicle check ask gate',
        runtime: 'codex',
        model,
        reasoningEffort: 'medium',
        prompt: [
          ASK_GATE_PROMPT,
          context,
          `### 提案员的理由\n${proposal.reason}`,
          `### 拟给用户的界面\n${JSON.stringify(view)}`,
        ].join('\n\n'),
        schema: ASK_GATE_SCHEMA as unknown as Record<string, unknown>,
      })) as { needs_user?: unknown; holds?: unknown; reason?: unknown };
      const gate: Review = {
        agree: out.needs_user === true,
        needsUser: out.needs_user === true,
        holds: out.holds === true,
        reason: String(out.reason ?? '').slice(0, 2000),
        model,
      };
      if (!gate.needsUser && gate.holds) {
        settleSuspect(db, s.id, { state: 'cleared', review: gate }, this.now());
        return true;
      }
      if (gate.needsUser || s.review !== null) {
        this.ask(db, s, proposal, view, gate);
        return true;
      }
      db.prepare(
        `UPDATE check_suspects SET state = 'open', proposal = NULL, review = ?, note = ?, lease_until = NULL WHERE id = ?`,
      ).run(JSON.stringify(gate), `${s.note}；复核：${gate.reason}`.slice(0, 1200), s.id);
      return true;
    } catch (err) {
      if (this.stopped.signal.aborted) {
        settleSuspect(db, s.id, { state: 'review' });
        return false;
      }
      if (err instanceof ChannelUnavailable) {
        deferSuspect(db, s.id, 'review', errorText(err), this.retryAt('codex'));
        return false;
      }
      if (failSuspect(db, s.id, 'review', errorText(err), this.now()) === 'failed') this.failed('suspect', s.id, err);
      return true;
    }
  }

  releaseHeld(db: Database): void {
    const held = db.prepare(`SELECT id FROM check_suspects WHERE state = 'held' ORDER BY tier, id`).all() as Array<{
      id: number;
    }>;
    for (const h of held) if (!this.applyHeld(db, h.id)) break;
  }

  applyHeld(db: Database, id: number): boolean {
    const s = suspectRow(db, id);
    if (!s || s.state !== 'held') return true;
    const gate = currentAutofixState(db, this.settings());
    const proposal = JSON.parse(s.proposal ?? '{}') as Proposal;
    const review = JSON.parse(s.review ?? '{}') as Review;
    const steps = parsePlanSteps(proposal.steps);
    if (gate.mode === 'off') {
      this.ask(
        db,
        s,
        proposal,
        templateView(db, s, { steps, tendency: proposal.reason.slice(0, 120), question: proposal.question }),
        review,
      );
      return true;
    }
    if (!gate.open) return false;
    try {
      db.transaction(() => {
        if (anyRetracted(db, ids(s.statement_ids)) || planBasis(db, steps, null) !== proposal.basis) {
          db.prepare(`UPDATE check_suspects SET state = 'open', proposal = NULL, review = NULL WHERE id = ?`).run(s.id);
          return;
        }
        const { kept, dropped } = withoutUndone(db, steps);
        if (dropped.length > 0) {
          if (kept.length === 0)
            settleSuspect(
              db,
              s.id,
              { state: 'cleared', proposal: { ...proposal, blockers: dropped.map(undoneBlocker) } },
              this.now(),
            );
          else
            db.prepare(`UPDATE check_suspects SET state = 'open', proposal = NULL, review = NULL WHERE id = ?`).run(
              s.id,
            );
          return;
        }
        const blockers = autofixBlockers(db, steps);
        if (blockers.length > 0) {
          this.ask(
            db,
            s,
            { ...proposal, blockers },
            templateView(db, s, { steps, tendency: proposal.reason.slice(0, 120), question: proposal.question }),
            review,
          );
          return;
        }
        const requestId = this.createRequest(db, s, userQuestion(db, s, proposal.question));
        const note = `系统自动修正：${proposal.reason}`.slice(0, 1000);
        const { answerId } = applySystemFix(db, requestId, s.id, steps, note, CHECK_ACTOR);
        settleSuspect(db, s.id, { state: 'fixed', requestId, answerId }, this.now());
      }).immediate();
    } catch (err) {
      if (failSuspect(db, s.id, 'open', errorText(err), this.now()) === 'failed') this.failed('suspect', s.id, err);
    }
    return true;
  }

  /** The source material of a suspect, with the neighbouring fragments and the statements that settle references. */
  private material(db: Database, s: SuspectRow, row: RequestRow, heading: string): string {
    const around = surroundingsText(db, ids(row.source_fragment_ids), ids(s.statement_ids));
    return `${requestContextText(db, row, heading)}\n\n${around}`;
  }

  private createRequest(db: Database, s: SuspectRow, question: string): number {
    const row = phantomRow(db, s, question);
    const res = addClarificationRequest(
      {
        requestType: 'system_check',
        riskLevel: 'low',
        question: row.question,
        context: row.context,
        sourceFragmentIds: row.source_fragment_ids ?? '[]',
        relatedEntityIds: row.related_entity_ids,
      },
      CHECK_ACTOR,
    );
    return res.id;
  }

  ask(db: Database, s: SuspectRow, proposal: Proposal, view: Record<string, unknown>, review?: Review): void {
    const question = viewQuestion(view) ?? userQuestion(db, s, proposal.question);
    db.transaction(() => {
      const requestId = this.createRequest(db, s, question);
      const row = requestRow(db, requestId);
      const existing = db.prepare(`SELECT status FROM check_request_views WHERE request_id = ?`).get(requestId) as
        { status: string } | undefined;
      if (!existing || existing.status !== 'ready') {
        let stored = false;
        try {
          const checked = storeHostCheckView(db, row, view, PROPOSE_MODEL);
          stored = checked.blocks.some((b) => b.kind === 'choice' && b.options.some((o) => o.confirmable));
        } catch (err) {
          log.warn('chronicle check view rejected', { suspect: s.id, err });
        }
        if (!stored)
          storeHostCheckView(
            db,
            row,
            templateView(db, s, { steps: proposal.steps ?? null, tendency: proposal.reason.slice(0, 120), question }),
            PROPOSE_MODEL,
          );
      }
      settleSuspect(db, s.id, { state: 'asked', proposal, ...(review ? { review } : {}), requestId }, this.now());
    }).immediate();
  }

  private failed(kind: string, id: number, err: unknown): void {
    try {
      recordRuntimeEvent({
        severity: 'warn',
        summary: `Chronicle check stopped retrying ${kind} ${id}: ${errorText(err).slice(0, 200)}`,
        agentGroupId: CHECK_GROUP_ID,
        detail: {
          kind: 'chronicle.finding-case-stalled',
          reason: 'failed-repeatedly',
          count: 1,
          oldestAgeHours: null,
          thresholdHours: 0,
        },
      });
    } catch (e) {
      log.warn('chronicle check failure event not recorded', { err: e });
    }
  }
}

function undoneBlocker(step: PlanStep): string {
  return `undone_correction:${stepKey(step) ?? step.op}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

let active: CheckFunnel | null = null;
let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;

export function startCheckFunnel(models: HostModelCapabilities): void {
  if (active) return;
  const funnel = new CheckFunnel({ models });
  active = funnel;
  const tick = () => {
    if (running) return;
    running = funnel
      .tick()
      .catch((err) => log.error('chronicle check tick failed', { err }))
      .finally(() => {
        running = null;
      });
  };
  timer = setInterval(tick, TICK_MS);
  timer.unref();
  tick();
}

export async function stopCheckFunnel(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  active?.stop();
  active = null;
  await running;
}

export async function runCheckTickOnce(): Promise<unknown> {
  if (!active) return { running: false };
  await running;
  await active.tick();
  const db = getWritableDb();
  return {
    running: true,
    suspects: db.prepare('SELECT state, COUNT(*) AS n FROM check_suspects GROUP BY state').all(),
    calls: db.prepare('SELECT stage, COUNT(*) AS n, SUM(ok) AS ok FROM check_calls GROUP BY stage').all(),
  };
}

export function kickCheckFunnel(): void {
  if (!active || running) return;
  running = active
    .tick()
    .catch((err) => log.error('chronicle check tick failed', { err }))
    .finally(() => {
      running = null;
    });
}
