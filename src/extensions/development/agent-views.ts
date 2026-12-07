import { isApproved } from './conditions.js';
import { boardStage, statusStage, type PlannedStage, type StageFlag } from './stages.js';
import {
  terminalStatuses,
  type AcceptanceCondition,
  type ItemKind,
  type ItemStatus,
  type WorkExecution,
  type WorkItem,
  type WorkItemDetail,
} from './types.js';

export const FIND_DEFAULT_LIMIT = 10;
export const FIND_MAX_LIMIT = 50;
export const PAGE_DEFAULT_LIMIT = 10;
export const PAGE_MAX_LIMIT = 50;
const DESCRIPTION_LIMIT = 1500;
const PLAN_LIMIT = 600;
const CONDITION_LIMIT = 400;
const OPEN_CONDITIONS_SHOWN = 15;
const SUMMARY_LIMIT = 300;
const REASON_LIMIT = 200;
const CHANGE_VALUE_LIMIT = 2000;
const HIT_LIMIT = 80;
const TITLE_LIMIT = 60;
const MODULE_LIMIT = 24;
const CLI = 'pnpm workflow work-items';

export function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}… [truncated: ${limit} of ${text.length} chars]`;
}

function shorten(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

const PLAN_DOCUMENT = /^(docs|coordination)\/\S+\.md(#\S*)?$/;

export interface FindFilter {
  query?: string;
  status?: ItemStatus[];
  kind?: ItemKind;
  mainline?: string;
  module?: string;
  closed?: boolean;
  limit?: number;
  cursor?: string;
}

export interface FoundItem {
  id: string;
  title: string;
  status: ItemStatus;
  stage: PlannedStage;
  absorbedInto?: string;
  kind: ItemKind;
  module: string;
  mainline?: string;
  paused?: true;
  updated: string;
  hit?: string;
}

export interface Page<T> {
  total: number;
  items: T[];
  nextCursor?: string;
}

const STATUS_ORDER: ItemStatus[] = [
  'ready',
  'awaiting-verification',
  'awaiting-integration',
  'follow-up',
  'designed',
  'proposed',
  'deferred',
  'done',
  'withdrawn',
  'absorbed',
];

function boundedLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new Error('limit must be a positive integer');
  return Math.min(value, max);
}

function offsetOf(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  if (!/^\d+$/.test(cursor)) throw new Error('Invalid cursor');
  return Number(cursor);
}

function paged<T>(all: T[], limit: number, cursor: string | undefined): Page<T> {
  const offset = offsetOf(cursor);
  const items = all.slice(offset, offset + limit);
  const next = offset + items.length;
  return { total: all.length, items, ...(next < all.length ? { nextCursor: String(next) } : {}) };
}

function searchable(item: WorkItem): string[] {
  return [
    item.purpose,
    item.description,
    item.module,
    item.moduleKey ?? '',
    item.deduplicationKey ?? '',
    ...item.acceptance.map((condition) => condition.text),
  ];
}

function snippet(texts: string[], terms: string[]): string | undefined {
  const text = texts.filter(Boolean).join(' / ').replace(/\s+/g, ' ');
  const lower = text.toLowerCase();
  const at = Math.min(...terms.map((term) => lower.indexOf(term)).filter((i) => i >= 0));
  if (!Number.isFinite(at)) return undefined;
  const start = Math.max(0, at - 30);
  return `${start > 0 ? '…' : ''}${text.slice(start, start + HIT_LIMIT)}${start + HIT_LIMIT < text.length ? '…' : ''}`;
}

export function findItems(items: WorkItem[], filter: FindFilter = {}): Page<FoundItem> {
  const limit = boundedLimit(filter.limit, FIND_DEFAULT_LIMIT, FIND_MAX_LIMIT);
  const terms = (filter.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const includeClosed = filter.closed || !!filter.status?.length;
  const ranks = new Map(
    items
      .filter((item) => item.kind === 'mainline' && item.rank !== undefined && !isTerminal(item.status))
      .map((item) => [item.id, item.rank!]),
  );
  const matches = items.filter((item) => {
    if (!includeClosed && isTerminal(item.status)) return false;
    if (filter.status?.length && !filter.status.includes(item.status)) return false;
    if (filter.kind && item.kind !== filter.kind) return false;
    if (filter.mainline && item.mainline !== filter.mainline && item.id !== filter.mainline) return false;
    if (filter.module && item.module !== filter.module && item.moduleKey !== filter.module) return false;
    if (!terms.length) return true;
    const text = [item.id, item.title, ...searchable(item)].join('\n').toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const titled = (item: WorkItem) => {
    const title = `${item.id} ${item.title}`.toLowerCase();
    return terms.length && terms.every((term) => title.includes(term)) ? 0 : 1;
  };
  const rank = (item: WorkItem) => (item.mainline ? ranks.get(item.mainline) : undefined) ?? Number.POSITIVE_INFINITY;
  const sorted = [...matches].sort(
    (a, b) =>
      titled(a) - titled(b) ||
      rank(a) - rank(b) ||
      STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) ||
      b.priority - a.priority ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.id.localeCompare(b.id),
  );
  const page = paged(sorted, limit, filter.cursor);
  return {
    ...page,
    items: page.items.map((item) => {
      const hit = terms.length && titled(item) ? snippet(searchable(item), terms) : undefined;
      return {
        id: item.id,
        title: shorten(item.title, TITLE_LIMIT),
        status: item.status,
        stage: itemStage(item),
        ...(item.absorbedInto ? { absorbedInto: item.absorbedInto } : {}),
        kind: item.kind,
        module: shorten(item.module, MODULE_LIMIT),
        ...(item.parent ? { parent: item.parent } : {}),
        ...(item.mainline ? { mainline: item.mainline } : {}),
        ...(item.pause ? { paused: true as const } : {}),
        updated: item.updatedAt.slice(0, 10),
        ...(hit ? { hit } : {}),
      };
    }),
  };
}

function isTerminal(status: ItemStatus): boolean {
  return (terminalStatuses as readonly ItemStatus[]).includes(status);
}

export function itemStage(item: Pick<WorkItem, 'status' | 'revision' | 'verificationRevision'>): PlannedStage {
  return statusStage(item.status, !!(item.verificationRevision ?? item.revision));
}

export type ItemPart = 'description' | 'conditions' | 'design';
export const ITEM_PARTS: readonly ItemPart[] = ['description', 'conditions', 'design'];

export function taskView(detail: WorkItemDetail) {
  const { item, executions } = detail;
  const open = item.acceptance.filter((condition) => condition.state === 'open');
  const resolved = (state: AcceptanceCondition['state']) =>
    item.acceptance.filter((condition) => condition.state === state).length;
  const running = executions.find((execution) => execution.status === 'running');
  const last = executions.filter((execution) => execution.status !== 'running').at(-1);
  const design = item.design;
  const id = item.id;
  const { stage, flags } = boardStage(item, executions, () => false);
  const more = [
    ...(item.description.length > DESCRIPTION_LIMIT ? [`${CLI} show --id ${id} --part description`] : []),
    `${CLI} show --id ${id} --part conditions`,
    ...(design ? [`${CLI} show --id ${id} --part design`] : []),
    `${CLI} history --id ${id}`,
    `${CLI} executions --id ${id}`,
  ];
  return {
    item: {
      id,
      title: item.title,
      kind: item.kind,
      status: item.status,
      stage,
      ...(flags.length ? { flags: flags as StageFlag[] } : {}),
      module: item.module,
      ...(item.moduleKey ? { moduleKey: item.moduleKey } : {}),
      ...(item.parent ? { parent: item.parent } : {}),
      ...(item.mainline ? { mainline: item.mainline } : {}),
      ...(item.rank !== undefined ? { rank: item.rank } : {}),
      purpose: item.purpose,
      impact: item.impact,
      description: clip(item.description, DESCRIPTION_LIMIT),
      ...(item.dependencies.length ? { dependencies: item.dependencies } : {}),
    },
    conditions: {
      open: open.slice(0, OPEN_CONDITIONS_SHOWN).map((condition) => ({
        id: condition.id,
        text: clip(condition.text, CONDITION_LIMIT),
        check: condition.check,
        ...(condition.label ? { label: condition.label } : {}),
        ...(condition.notBefore ? { notBefore: condition.notBefore } : {}),
        ...(condition.via ? { via: condition.via } : {}),
      })),
      ...(open.length > OPEN_CONDITIONS_SHOWN ? { openNotShown: open.length - OPEN_CONDITIONS_SHOWN } : {}),
      met: resolved('met'),
      transferred: resolved('transferred'),
      waived: resolved('waived'),
    },
    ...(design
      ? {
          design: {
            size: design.size,
            ...(design.brief ? { brief: design.brief } : {}),
            scope: design.scope,
            topic: design.topic,
            plan: PLAN_DOCUMENT.test(design.plan.trim()) ? design.plan.trim() : clip(design.plan, PLAN_LIMIT),
          },
        }
      : {}),
    authorization: {
      authorized: isApproved(item),
      ...(item.authorizedBy ? { by: clip(item.authorizedBy, REASON_LIMIT) } : {}),
      ...(item.approval ? { approval: item.approval.status } : {}),
    },
    ...(item.pause ? { pause: { ...item.pause, reason: clip(item.pause.reason, REASON_LIMIT) } } : {}),
    ...(item.withdrawal ? { withdrawal: item.withdrawal } : {}),
    ...(item.absorbedInto ? { absorbedInto: item.absorbedInto } : {}),
    ...(item.review
      ? { review: { verdict: item.review.verdict, summary: clip(item.review.summary, REASON_LIMIT) } }
      : {}),
    revision: item.revision,
    ...(item.verificationRevision ? { verificationRevision: item.verificationRevision } : {}),
    ...(item.integratedRevision ? { integratedRevision: item.integratedRevision } : {}),
    executions: {
      total: executions.length,
      ...(running
        ? {
            running: {
              id: running.id,
              role: running.role,
              agent: running.agent,
              session: running.session,
              deadline: running.deadline,
            },
          }
        : {}),
      ...(last ? { last: lastExecution(last) } : {}),
    },
    history: { total: detail.history?.length ?? 0 },
    more,
  };
}

function lastExecution(execution: WorkExecution) {
  const report = execution.report;
  return {
    id: execution.id,
    role: execution.role,
    status: execution.status,
    finishedAt: execution.finishedAt,
    ...(execution.retraction ? { retracted: true } : {}),
    ...(report?.verdict ? { verdict: report.verdict } : {}),
    ...(report?.partial ? { partial: true } : {}),
    ...(report ? { summary: clip(report.summary, SUMMARY_LIMIT) } : {}),
    ...(report?.remaining.length
      ? {
          remaining: report.remaining.slice(0, 5).map((entry) => clip(entry, REASON_LIMIT)),
          ...(report.remaining.length > 5 ? { remainingNotShown: report.remaining.length - 5 } : {}),
        }
      : {}),
  };
}

export function itemPart(item: WorkItem, part: ItemPart) {
  if (part === 'description') return { id: item.id, description: item.description };
  if (part === 'conditions') return { id: item.id, conditions: item.acceptance };
  if (part === 'design') return { id: item.id, design: item.design ?? null };
  throw new Error(`part must be one of ${ITEM_PARTS.join(', ')}`);
}

export interface HistoryRow {
  at: string;
  from: ItemStatus | null;
  to: ItemStatus;
  reason: string | null;
  snapshot?: WorkItem;
}

const BOOKKEEPING = new Set(['updatedAt', 'status']);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

function changesBetween(before: WorkItem, after: WorkItem): FieldChange[] {
  const changes: FieldChange[] = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (BOOKKEEPING.has(key)) continue;
    const a = (before as unknown as Record<string, unknown>)[key];
    const b = (after as unknown as Record<string, unknown>)[key];
    if (same(a, b)) continue;
    if (key === 'acceptance' && Array.isArray(a) && Array.isArray(b)) {
      const old = new Map((a as AcceptanceCondition[]).map((condition) => [condition.id, condition]));
      const current = new Map((b as AcceptanceCondition[]).map((condition) => [condition.id, condition]));
      for (const id of new Set([...old.keys(), ...current.keys()]))
        if (!same(old.get(id), current.get(id)))
          changes.push({ field: `acceptance.${id}`, before: old.get(id) ?? null, after: current.get(id) ?? null });
      if (!changes.some((change) => change.field.startsWith('acceptance.')))
        changes.push({ field: 'acceptance', before: a, after: b });
      continue;
    }
    changes.push({ field: key, before: a ?? null, after: b ?? null });
  }
  return changes;
}

function entryChanges(rows: HistoryRow[], index: number): FieldChange[] | null {
  const current = rows[index]?.snapshot;
  if (!current) return null;
  const previous = index > 0 ? rows[index - 1].snapshot : undefined;
  if (index > 0 && !previous) return null;
  return previous ? changesBetween(previous, current) : [];
}

export function changedFields(rows: HistoryRow[]): Array<string[] | null> {
  return rows.map((_, index) => entryChanges(rows, index)?.map((change) => change.field) ?? null);
}

export function historyPage(rows: HistoryRow[], options: { limit?: number; cursor?: string } = {}) {
  const limit = boundedLimit(options.limit, PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT);
  const entries = rows.map((row, index) => ({ row, index })).reverse();
  const page = paged(entries, limit, options.cursor);
  return {
    ...page,
    items: page.items.map(({ row, index }) => {
      const changes = entryChanges(rows, index);
      return {
        seq: index + 1,
        at: row.at,
        from: row.from,
        to: row.to,
        reason: row.reason === null ? null : clip(row.reason, REASON_LIMIT),
        ...(index === 0 ? { created: true } : {}),
        changed: changes ? changes.map((change) => change.field) : null,
      };
    }),
  };
}

function boundedValue(value: unknown): unknown {
  if (typeof value === 'string') return clip(value, CHANGE_VALUE_LIMIT);
  const json = JSON.stringify(value);
  return json !== undefined && json.length > CHANGE_VALUE_LIMIT ? clip(json, CHANGE_VALUE_LIMIT) : value;
}

export function historyEntry(rows: HistoryRow[], seq: number, options: { field?: string; item?: boolean } = {}) {
  if (!Number.isInteger(seq) || seq < 1 || seq > rows.length)
    throw new Error(`seq must be between 1 and ${rows.length}`);
  const index = seq - 1;
  const row = rows[index];
  if (options.item) {
    if (!row.snapshot) throw new Error(`History entry ${seq} has no recorded item`);
    return { seq, at: row.at, item: row.snapshot };
  }
  const changes = entryChanges(rows, index);
  if (options.field) {
    if (index === 0 && row.snapshot) {
      const value = options.field.startsWith('acceptance.')
        ? row.snapshot.acceptance.find((condition) => `acceptance.${condition.id}` === options.field)
        : (row.snapshot as unknown as Record<string, unknown>)[options.field];
      return { seq, field: options.field, before: null, after: value ?? null };
    }
    const change = changes?.find((entry) => entry.field === options.field);
    if (!change) throw new Error(`History entry ${seq} did not change ${options.field}`);
    return { seq, ...change };
  }
  const more = `${CLI} history --id ${row.snapshot?.id ?? '<id>'} --seq ${seq}`;
  return {
    seq,
    at: row.at,
    from: row.from,
    to: row.to,
    reason: row.reason === null ? null : clip(row.reason, CHANGE_VALUE_LIMIT),
    ...(index === 0 ? { created: true } : {}),
    changes:
      changes?.map((change) => ({
        field: change.field,
        before: boundedValue(change.before),
        after: boundedValue(change.after),
      })) ?? null,
    more: [`${more} --field <field>`, `${more} --item`],
  };
}

export function executionPage(executions: WorkExecution[], options: { limit?: number; cursor?: string } = {}) {
  const limit = boundedLimit(options.limit, PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT);
  const page = paged([...executions].reverse(), limit, options.cursor);
  return {
    ...page,
    items: page.items.map((execution) => ({
      id: execution.id,
      role: execution.role,
      status: execution.status,
      agent: execution.agent,
      startedAt: execution.startedAt,
      finishedAt: execution.finishedAt,
      ...(execution.retraction ? { retracted: true } : {}),
      ...(execution.report?.verdict ? { verdict: execution.report.verdict } : {}),
      ...(execution.report ? { summary: clip(execution.report.summary, REASON_LIMIT) } : {}),
    })),
  };
}

export interface StatsExecution {
  itemId: string;
  role: WorkExecution['role'];
  status: WorkExecution['status'];
  verdict: 'pass' | 'fail' | null;
  retracted: boolean;
  startedAt: string;
}

interface RoundGroup {
  items: number;
  verifications: number;
  threeOrMore: number;
  concluded: number;
  firstPassed: number;
}

const emptyGroup = (): RoundGroup => ({ items: 0, verifications: 0, threeOrMore: 0, concluded: 0, firstPassed: 0 });
const share = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 1000 : null);
const groupView = (key: string, name: string, group: RoundGroup) => ({
  [key]: name,
  items: group.items,
  verifications: group.verifications,
  threeOrMore: group.threeOrMore,
  firstPassRate: share(group.firstPassed, group.concluded),
});

export function verificationStats(items: Array<{ id: string; kind: ItemKind }>, executions: StatsExecution[]) {
  const kinds = new Map(items.map((item) => [item.id, item.kind]));
  const byItem = new Map<string, StatsExecution[]>();
  for (const execution of executions) {
    const list = byItem.get(execution.itemId);
    if (list) list.push(execution);
    else byItem.set(execution.itemId, [execution]);
  }
  const rounds = new Map<number, number>();
  const outcomes = { pass: 0, fail: 0, none: 0 };
  const afterPass = { verifications: 0, withoutImplementation: 0 };
  const total = emptyGroup();
  const months = new Map<string, RoundGroup>();
  const kindGroups = new Map<string, RoundGroup>();
  let most = { rounds: 0, items: [] as string[] };
  for (const [itemId, list] of byItem) {
    const verifications = list.filter((execution) => execution.role === 'verification');
    if (!verifications.length) continue;
    let passSeen = false;
    let implementedSincePass = false;
    let first: 'pass' | 'fail' | null = null;
    for (const execution of list) {
      if (execution.role === 'implementation') {
        implementedSincePass = true;
        continue;
      }
      if (passSeen) {
        afterPass.verifications++;
        if (!implementedSincePass) afterPass.withoutImplementation++;
      }
      const outcome = execution.retracted ? null : execution.verdict;
      if (outcome === 'pass') {
        outcomes.pass++;
        passSeen = true;
        implementedSincePass = false;
      } else if (outcome === 'fail') outcomes.fail++;
      else outcomes.none++;
      first ??= outcome;
    }
    const count = verifications.length;
    rounds.set(count, (rounds.get(count) ?? 0) + 1);
    if (count > most.rounds) most = { rounds: count, items: [itemId] };
    else if (count === most.rounds && most.items.length < 5) most.items.push(itemId);
    const month = verifications[0].startedAt.slice(0, 7);
    const kind = kinds.get(itemId) ?? 'unknown';
    for (const group of [
      total,
      months.get(month) ?? months.set(month, emptyGroup()).get(month)!,
      kindGroups.get(kind) ?? kindGroups.set(kind, emptyGroup()).get(kind)!,
    ]) {
      group.items++;
      group.verifications += count;
      if (count >= 3) group.threeOrMore++;
      if (first) {
        group.concluded++;
        if (first === 'pass') group.firstPassed++;
      }
    }
  }
  return {
    items: items.length,
    verifiedItems: total.items,
    verifications: total.verifications,
    outcomes,
    rounds: [...rounds].sort((a, b) => a[0] - b[0]).map(([count, itemCount]) => ({ rounds: count, items: itemCount })),
    threeOrMore: { items: total.threeOrMore, share: share(total.threeOrMore, total.items) },
    mostRounds: most,
    firstPass: { items: total.concluded, passed: total.firstPassed, rate: share(total.firstPassed, total.concluded) },
    afterPass,
    byMonth: [...months]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([month, group]) => groupView('month', month, group)),
    byKind: [...kindGroups]
      .sort((a, b) => b[1].items - a[1].items)
      .map(([kind, group]) => groupView('kind', kind, group)),
  };
}

export function executionView(
  execution: WorkExecution,
  options: { item?: boolean } = {},
  itemAtStart: WorkItem | null = execution.itemSnapshot ?? null,
) {
  const { itemSnapshot: _snapshot, ...rest } = execution;
  return options.item ? { ...rest, item: itemAtStart } : rest;
}

export function itemDigest(item: WorkItem) {
  return {
    id: item.id,
    title: item.title,
    kind: item.kind,
    status: item.status,
    stage: itemStage(item),
    revision: item.revision,
    ...(item.verificationRevision ? { verificationRevision: item.verificationRevision } : {}),
    ...(item.integratedRevision ? { integratedRevision: item.integratedRevision } : {}),
    authorized: isApproved(item),
    ...(item.approval ? { approval: item.approval.status } : {}),
    ...(item.parent ? { parent: item.parent } : {}),
    ...(item.mainline ? { mainline: item.mainline } : {}),
    ...(item.rank !== undefined ? { rank: item.rank } : {}),
    ...(item.pause ? { pause: item.pause } : {}),
    ...(item.withdrawal ? { withdrawal: item.withdrawal } : {}),
    ...(item.absorbedInto ? { absorbedInto: item.absorbedInto } : {}),
    ...(item.proposalRetained ? { proposalRetained: item.proposalRetained } : {}),
    ...(item.review ? { review: { verdict: item.review.verdict, reviewer: item.review.reviewer } } : {}),
    openConditions: item.acceptance.filter((condition) => condition.state === 'open').map((condition) => condition.id),
  };
}

export function executionDigest(execution: WorkExecution) {
  const { itemSnapshot: _snapshot, report, ...rest } = execution;
  return {
    ...rest,
    ...(report
      ? {
          report: {
            ...(report.verdict ? { verdict: report.verdict } : {}),
            ...(report.partial ? { partial: true } : {}),
            summary: clip(report.summary, REASON_LIMIT),
          },
        }
      : {}),
  };
}
