import type {
  AcceptanceCondition,
  ConditionCheck,
  ConditionInput,
  ItemStatus,
  WorkExecution,
  WorkItem,
  WorkItemPause,
} from './types.js';
import { internalWordingProblems } from '../../shared/notifications/readability.js';
import { conditionChecks, terminalStatuses } from './types.js';

export const USER_CONDITION_TEXT_MAX = 200;
export const USER_CONDITION_LABEL_MAX = 30;

function validUserWording(field: 'text' | 'label', value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`A user condition needs a ${field}`);
  if (Array.from(value).length > max) throw new Error(`A user condition ${field} must be at most ${max} characters`);
  const problems = internalWordingProblems(value);
  if (problems.length)
    throw new Error(
      `A user condition ${field} is read by the user: no item or condition IDs, paths, interface names or symbols (${problems.join('; ')})`,
    );
  return value;
}

export function validUserConditionWording(input: { label: unknown; text: unknown }): { label: string; text: string } {
  const text = validUserWording('text', input.text, USER_CONDITION_TEXT_MAX);
  const label = validUserWording('label', input.label, USER_CONDITION_LABEL_MAX);
  return { label: label.trim(), text };
}

export function decisive(executions: WorkExecution[]): WorkExecution[] {
  return executions.filter((e) => !e.retraction && !(e.status === 'expired' && !e.report));
}

export function rewrittenRevision<T extends string | null | undefined>(
  item: Pick<WorkItem, 'revisionRewrites'>,
  sha: T,
): T | string {
  let current: T | string = sha;
  for (const rewrite of item.revisionRewrites ?? []) if (rewrite.from === current) current = rewrite.to;
  return current;
}

export function isTerminal(status: ItemStatus): boolean {
  return (terminalStatuses as readonly ItemStatus[]).includes(status);
}

export function isApproved(item: Pick<WorkItem, 'authorizedBy' | 'approval'>): boolean {
  return !!item.authorizedBy && item.approval?.status !== 'pending' && item.approval?.status !== 'rejected';
}

export function startEpoch(execution: Pick<WorkExecution, 'itemAt' | 'itemSnapshot'>): number {
  return execution.itemAt?.verificationEpoch ?? execution.itemSnapshot?.verificationEpoch ?? 0;
}

export function isResolved(condition: AcceptanceCondition): boolean {
  return condition.state !== 'open';
}

export function delegatedRecord(condition: AcceptanceCondition): boolean {
  return (
    (condition.state === 'met' && condition.evidence?.origin?.channel === 'delegated') ||
    (condition.state === 'waived' && condition.waiver?.authorizedBy !== undefined)
  );
}

export function followUpPending(item: Pick<WorkItem, 'acceptance'>): boolean {
  return item.acceptance.some(
    (condition) => (condition.check !== 'code' && condition.state === 'open') || delegatedRecord(condition),
  );
}

export function partiallyImplemented(executions: WorkExecution[]): boolean {
  const latest = decisive(executions).at(-1);
  return latest?.role === 'implementation' && latest.status === 'completed' && !!latest.report?.partial;
}

export function openConditions(item: Pick<WorkItem, 'acceptance'>, check?: ConditionCheck): AcceptanceCondition[] {
  return item.acceptance.filter((c) => c.state === 'open' && (!check || c.check === check));
}

export function codeResolved(
  item: Pick<WorkItem, 'revision' | 'verificationRevision' | 'revisionRewrites'>,
  condition: AcceptanceCondition,
): boolean {
  if (condition.state === 'transferred' || condition.state === 'waived') return true;
  if (condition.state !== 'met') return false;
  if (condition.check !== 'code') return true;
  const target = item.verificationRevision ?? item.revision;
  return !!target && rewrittenRevision(item, condition.evidence?.revision ?? null) === target;
}

export function pendingCode(item: WorkItem): AcceptanceCondition[] {
  return item.acceptance.filter((condition) => condition.check === 'code' && !codeResolved(item, condition));
}

export function isDue(condition: AcceptanceCondition, now = Date.now()): boolean {
  return !condition.notBefore || Date.parse(condition.notBefore) <= now;
}

export function conditionsFrom(
  input: unknown,
  existing: AcceptanceCondition[] = [],
  options: { keep?: AcceptanceCondition[] } = {},
): AcceptanceCondition[] {
  if (!Array.isArray(input) || !input.length) throw new Error('acceptance must be a nonempty array');
  const taken = new Set(existing.map((c) => c.id));
  let next = 1;
  const freshId = (prefix: string) => {
    while (taken.has(`${prefix}${next}`)) next += 1;
    const id = `${prefix}${next}`;
    taken.add(id);
    return id;
  };
  return input.map((entry: ConditionInput) => {
    const value = typeof entry === 'string' ? { text: entry } : entry;
    if (!value || typeof value !== 'object' || typeof value.text !== 'string' || !value.text.trim())
      throw new Error('Each acceptance condition needs text');
    const check = value.check ?? 'code';
    if (!conditionChecks.includes(check)) throw new Error(`check must be one of ${conditionChecks.join(', ')}`);
    if (value.notBefore !== undefined) {
      if (check === 'code') throw new Error('notBefore applies only to production and user conditions');
      if (!Number.isFinite(Date.parse(value.notBefore))) throw new Error('notBefore must be an ISO date');
    }
    if (check === 'production' && (typeof value.via !== 'string' || !value.via.trim()))
      throw new Error(
        'A production condition needs via: the read-only interface that proves it, such as a Runtime Board GET path',
      );
    if (check !== 'production' && value.via !== undefined) throw new Error('via applies only to production conditions');
    if (check !== 'user' && value.label !== undefined) throw new Error('label applies only to user conditions');
    const unchanged =
      check === 'user' &&
      value.label === undefined &&
      !!options.keep?.some((kept) => kept.check === 'user' && !kept.label && kept.text === value.text);
    if (check === 'user' && !unchanged) {
      validUserWording('text', value.text, USER_CONDITION_TEXT_MAX);
      validUserWording('label', value.label, USER_CONDITION_LABEL_MAX);
    }
    return {
      id: freshId('c'),
      text: value.text,
      check,
      ...(value.label ? { label: value.label.trim() } : {}),
      ...(value.notBefore ? { notBefore: new Date(value.notBefore).toISOString() } : {}),
      ...(value.via ? { via: value.via } : {}),
      state: 'open' as const,
    };
  });
}

export function deriveStatus(item: WorkItem, executions: WorkExecution[]): ItemStatus {
  if (item.kind === 'mainline' || isTerminal(item.status)) return item.status;
  if (!isApproved(item)) {
    if (item.status === 'deferred' && !item.approval) return 'deferred';
    return item.status === 'designed' || item.approval ? 'designed' : 'proposed';
  }
  if (executions.some((e) => e.status === 'running')) return item.revision ? 'awaiting-verification' : 'ready';
  if (partiallyImplemented(executions)) return 'ready';
  const latest = decisive(executions).at(-1);
  if (!item.revision) return 'ready';
  const target = item.verificationRevision ?? item.revision;
  if (
    latest?.role === 'verification' &&
    latest.status === 'completed' &&
    latest.report?.verdict === 'fail' &&
    rewrittenRevision(item, latest.report.revision) === target &&
    startEpoch(latest) === (item.verificationEpoch ?? 0)
  )
    return 'ready';
  if (pendingCode(item).length) return 'awaiting-verification';
  if (!item.integratedRevision) return 'awaiting-integration';
  return followUpPending(item) ? 'follow-up' : 'done';
}

export function reopenCodeConditions(item: WorkItem): void {
  item.acceptance = item.acceptance.map((condition) => {
    if (condition.check !== 'code' || condition.state !== 'met') return condition;
    const { evidence: _evidence, ...open } = condition;
    return { ...open, state: 'open' };
  });
}

const PENDING_WORDING =
  /待定|未验证|未核对|待核对|待部署|部署后|待用户|用户确认|pending|not (?:yet )?(?:run|verified|checked|deployed)/i;
const ABSORPTION_WORDING = /并入|合并|重复|取代|duplicate|merged|superseded|folded/i;

export interface MigrationDecisions {
  conditions?: Array<{ item: string; condition: string; as: 'met' | 'production' | 'user' }>;
  absorbed?: Array<{ item: string; into: string }>;
}

export interface LegacyFlag {
  item: string;
  kind: 'pending-wording' | 'missing-via' | 'paused-from-blocked' | 'absorption-candidate';
  condition?: string;
  text: string;
}

export function isLegacyItem(raw: unknown): boolean {
  const acceptance = (raw as { acceptance?: unknown[] }).acceptance;
  return Array.isArray(acceptance) && acceptance.some((entry) => typeof entry === 'string');
}

interface LegacyFields {
  status: string;
  acceptance: string[];
  blockedFrom?: string;
  observation?: { until: string; criteria: string[]; evidence?: string[] };
}
type LegacyItem = Omit<WorkItem, 'acceptance' | 'status'> & LegacyFields;

function legacyPass(item: LegacyItem, executions: WorkExecution[]): WorkExecution | null {
  const latest = decisive(executions).at(-1);
  const pass =
    latest?.role === 'verification' &&
    latest.status === 'completed' &&
    latest.report?.verdict === 'pass' &&
    rewrittenRevision(item, latest.report.revision) === (item.verificationRevision ?? item.revision) &&
    startEpoch(latest) === (item.verificationEpoch ?? 0) &&
    latest.report.remaining.length === 0 &&
    latest.report.acceptanceEvidence?.length === item.acceptance.length;
  return pass ? latest : null;
}

export function fromLegacy(
  raw: WorkItem,
  executions: WorkExecution[],
  decisions: MigrationDecisions = {},
): { item: WorkItem; flags: LegacyFlag[] } {
  const legacy = raw as unknown as LegacyItem;
  const flags: LegacyFlag[] = [];
  const decided = (condition: string) =>
    decisions.conditions?.find((entry) => entry.item === legacy.id && entry.condition === condition)?.as;
  const pass = legacyPass(legacy, executions);
  const evidenceOf = (execution: WorkExecution, text: string) => ({
    text,
    by: `${execution.agent} (${execution.session})`,
    at: execution.finishedAt ?? execution.startedAt,
    revision: execution.report?.revision ?? null,
  });
  const code: AcceptanceCondition[] = legacy.acceptance.map((text, index) => {
    const condition: AcceptanceCondition = { id: `c${index + 1}`, text, check: 'code', state: 'open' };
    if (legacy.kind === 'mainline') return condition;
    const evidence = pass?.report?.acceptanceEvidence?.[index];
    if (pass && evidence !== undefined) {
      if (PENDING_WORDING.test(evidence) && legacy.status !== 'done') {
        const as = decided(condition.id);
        if (as === 'production' || as === 'user') {
          if (as === 'production') flags.push({ item: legacy.id, kind: 'missing-via', condition: condition.id, text });
          return { ...condition, check: as };
        }
        if (as !== 'met') {
          flags.push({ item: legacy.id, kind: 'pending-wording', condition: condition.id, text: evidence });
          return condition;
        }
      }
      return { ...condition, state: 'met', evidence: evidenceOf(pass, evidence) };
    }
    if (legacy.status === 'done')
      return {
        ...condition,
        state: 'met',
        evidence: { text: 'Closed before the condition model', by: 'migration', at: legacy.updatedAt, revision: null },
      };
    return condition;
  });
  const production: AcceptanceCondition[] = (legacy.observation?.criteria ?? []).map((text, index) => {
    const id = `c${code.length + index + 1}`;
    const recorded = legacy.observation?.evidence?.[index] ?? legacy.observation?.evidence?.join('\n');
    const condition: AcceptanceCondition = {
      id,
      text,
      check: 'production',
      notBefore: legacy.observation!.until,
      state: 'open',
    };
    if (recorded)
      return {
        ...condition,
        state: 'met',
        evidence: { text: recorded, by: 'observation evidence', at: legacy.updatedAt, revision: null },
      };
    if (legacy.status !== 'done' && legacy.status !== 'withdrawn')
      flags.push({ item: legacy.id, kind: 'missing-via', condition: id, text });
    return condition;
  });
  const { blockedFrom: _blockedFrom, observation: _observation, acceptance: _acceptance, ...rest } = legacy;
  const item = { ...rest, acceptance: [...code, ...production] } as unknown as WorkItem;
  if (legacy.status === 'blocked') {
    const pause: WorkItemPause = {
      kind: 'waiting-external',
      reason: legacy.reason ?? 'Blocked before the condition model',
      since: legacy.updatedAt,
      by: 'migration',
    };
    item.pause = pause;
    flags.push({ item: legacy.id, kind: 'paused-from-blocked', text: pause.reason });
  }
  const absorbedInto = decisions.absorbed?.find((entry) => entry.item === legacy.id)?.into;
  if (legacy.status === 'withdrawn' && absorbedInto) {
    item.status = 'absorbed';
    item.absorbedInto = absorbedInto;
    return { item, flags };
  }
  if (legacy.status === 'withdrawn' && ABSORPTION_WORDING.test(legacy.reason ?? ''))
    flags.push({ item: legacy.id, kind: 'absorption-candidate', text: legacy.reason ?? '' });
  const stored = legacy.status === 'blocked' ? (legacy.blockedFrom ?? 'ready') : legacy.status;
  if (stored === 'ready' && item.revision) {
    const latest = decisive(executions).at(-1);
    const failed =
      latest?.role === 'verification' &&
      latest.report?.verdict === 'fail' &&
      rewrittenRevision(item, latest.report.revision) === (item.verificationRevision ?? item.revision);
    if (failed) item.verificationEpoch = startEpoch(latest);
    else {
      item.revision = null;
      item.verificationRevision = null;
    }
  }
  item.status = (
    isTerminal(stored as ItemStatus) || stored === 'proposed' || stored === 'designed' || legacy.kind === 'mainline'
      ? stored
      : 'ready'
  ) as ItemStatus;
  item.status = deriveStatus(item, executions);
  return { item, flags };
}
