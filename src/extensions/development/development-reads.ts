import type { GroupedView } from './groups.js';
import { onWorkItemsChanged, type WorkStore } from './store.js';
import type { WorkExecution, WorkItem, WorkItemDetail, WorkItemListEntry } from './types.js';
import { boardStage, type BoardStage } from './stages.js';
import { readConfirmations, type PendingConfirmation } from './confirmations.js';
import { realtimeHub, type RealtimeHub } from '../../core/runtime-board/realtime-hub.js';
import { swrCache, type CacheEntry } from '../../shared/util/swr-cache.js';

export const APPROVALS_CACHE_MS = 30_000;
export const LIST_FRESH_MS = 15_000;
export const LIST_USABLE_STALE_MS = 10 * 60_000;
export const LIST_MAX_WAIT_MS = 3_000;

let nextInstance = 0;

export class DevelopmentReadPendingError extends Error {
  constructor() {
    super('development registry read is still running');
    this.name = 'DevelopmentReadPendingError';
  }
}

export function listEntry(item: WorkItem, stage: BoardStage = boardStage(item, [], () => false)): WorkItemListEntry {
  const entry: WorkItemListEntry = {
    id: item.id,
    title: item.title,
    kind: item.kind,
    status: item.status,
    module: item.module,
    impact: item.impact,
    priority: item.priority,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    stage: stage.stage,
  };
  if (stage.flags.length) entry.flags = stage.flags;
  if (stage.sentBack) entry.sentBack = stage.sentBack;
  if (item.pause) entry.pause = { kind: item.pause.kind };
  if (item.parent !== undefined) entry.parent = item.parent;
  if (item.mainline !== undefined) entry.mainline = item.mainline;
  if (item.rank !== undefined) entry.rank = item.rank;
  if (item.moduleKey !== undefined) entry.moduleKey = item.moduleKey;
  if (item.kind === 'mainline') entry.purpose = item.purpose;
  if (item.absorbedInto) entry.absorbedInto = item.absorbedInto;
  if (item.dependencies?.length) entry.dependencies = item.dependencies;
  return entry;
}

export interface RunningBuild {
  key(): Promise<string | null>;
  contains(revision: string): Promise<boolean>;
}

export const BUILD_KEY_MS = 10_000;
export const BUILD_CHECK_TIMEOUT_MS = 30_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`build check took longer than ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function createBuildAnswers(
  build: RunningBuild,
  options: { now: () => number; keyMs: number; onChange: () => void; timeoutMs?: number },
) {
  const timeoutMs = options.timeoutMs ?? BUILD_CHECK_TIMEOUT_MS;
  let key: string | null | undefined;
  let keyAt = Number.NEGATIVE_INFINITY;
  let keyRead: Promise<void> | null = null;
  let draining: Promise<void> | null = null;
  const answers = new Map<string, boolean>();
  const shown = new Map<string, boolean>();
  const pending = new Set<string>();
  let checking: string | null = null;

  function readKey() {
    if (keyRead || options.now() - keyAt < options.keyMs) return;
    keyRead = withTimeout(build.key(), timeoutMs)
      .then(
        (next) => {
          if (next !== key) {
            for (const revision of answers.keys()) pending.add(revision);
            answers.clear();
            key = next;
          }
        },
        () => {
          answers.clear();
          key = null;
        },
      )
      .finally(() => {
        keyAt = options.now();
        keyRead = null;
        drain();
      });
  }

  function drain() {
    if (draining || keyRead || key === undefined || !pending.size) return;
    if (key === null) {
      pending.clear();
      return;
    }
    draining = (async () => {
      let changed = false;
      while (pending.size && !keyRead) {
        const [revision] = pending;
        pending.delete(revision);
        checking = revision;
        const asked: string | null | undefined = key;
        const answer = await withTimeout(build.contains(revision), timeoutMs).then(
          (value) => value,
          () => undefined,
        );
        checking = null;
        if (asked !== key || answer === undefined) continue;
        answers.set(revision, answer);
        if (answer !== (shown.get(revision) ?? false)) changed = true;
      }
      if (changed) options.onChange();
    })().finally(() => {
      draining = null;
      if (pending.size) drain();
    });
  }

  return {
    lookup(revision: string): boolean {
      readKey();
      const answer = answers.get(revision);
      if (answer === undefined && key !== null && checking !== revision) pending.add(revision);
      drain();
      shown.set(revision, answer ?? false);
      return answer ?? false;
    },
    async settled(): Promise<void> {
      for (;;) {
        if (!keyRead && !draining) drain();
        const running = keyRead ?? draining;
        if (!running) return;
        await running;
      }
    },
  };
}

function stages(executions: WorkExecution[], contains: (revision: string) => boolean) {
  const byItem = new Map<string, WorkExecution[]>();
  for (const execution of executions) {
    const own = byItem.get(execution.itemId);
    if (own) own.push(execution);
    else byItem.set(execution.itemId, [execution]);
  }
  return (item: WorkItem) => boardStage(item, byItem.get(item.id) ?? [], contains);
}

export interface DevelopmentReads {
  approvals(processed: boolean): Promise<WorkItem[]>;
  confirmations(): Promise<PendingConfirmation[]>;
  list(): Promise<WorkItemListEntry[]>;
  groups(): Promise<GroupedView>;
  detail(id: string): Promise<WorkItemDetail | null>;
  invalidate(): void;
  buildSettled(): Promise<void>;
  dispose(): void;
}

export function createDevelopmentReads(options: {
  open: () => WorkStore;
  approvalsCacheMs?: number;
  build?: RunningBuild;
  buildKeyMs?: number;
  now?: () => number;
  hub?: RealtimeHub;
}): DevelopmentReads {
  const open = options.open;
  const approvalsCacheMs = options.approvalsCacheMs ?? APPROVALS_CACHE_MS;
  const now = options.now ?? Date.now;
  let generation = 0;
  const inflight = new Map<string, { generation: number; promise: Promise<unknown> }>();
  const cached = new Map<string, { at: number; value: unknown }>();
  const copies = new Map<string, CacheEntry<unknown>>();
  const instance = nextInstance++;

  async function readShared<T>(name: string, query: (store: WorkStore) => Promise<T>): Promise<T> {
    const started = generation;
    const result = await swrCache<T>({
      key: `development-reads:${instance}:${started}:${name}`,
      freshMs: LIST_FRESH_MS,
      usableStaleMs: LIST_USABLE_STALE_MS,
      maxWaitMs: LIST_MAX_WAIT_MS,
      keepOnErrorMs: LIST_FRESH_MS + LIST_USABLE_STALE_MS,
      now: now(),
      label: `development-${name}`,
      store: {
        read: async () => (started === generation ? ((copies.get(name) as CacheEntry<T> | undefined) ?? null) : null),
        write: async (entry) => {
          if (started === generation) copies.set(name, entry);
        },
      },
      read: async () => {
        const store = open();
        try {
          return await query(store);
        } finally {
          store.close();
        }
      },
    });
    if (result.status === 'pending') throw new DevelopmentReadPendingError();
    return result.value;
  }

  function read<T>(key: string, query: (store: WorkStore) => Promise<T>, cacheMs = 0): Promise<T> {
    const hit = cached.get(key);
    if (hit && now() - hit.at < cacheMs) return Promise.resolve(hit.value as T);
    const running = inflight.get(key);
    if (running && running.generation === generation) return running.promise as Promise<T>;
    const started = generation;
    const startedAt = now();
    const promise = (async () => {
      const store = open();
      try {
        return await query(store);
      } finally {
        store.close();
      }
    })();
    const entry = { generation: started, promise };
    inflight.set(key, entry);
    void promise
      .then(
        (value) => {
          if (cacheMs > 0 && started === generation) cached.set(key, { at: startedAt, value });
        },
        () => {},
      )
      .finally(() => {
        if (inflight.get(key) === entry) inflight.delete(key);
      });
    return promise;
  }

  const builds = options.build
    ? createBuildAnswers(options.build, {
        now,
        keyMs: options.buildKeyMs ?? BUILD_KEY_MS,
        onChange: () => invalidate(),
      })
    : null;
  const buildCheck = () => (revision: string) => builds?.lookup(revision) ?? false;

  const invalidate = () => {
    generation += 1;
    cached.clear();
    copies.clear();
  };
  const unsubscribeWrites = onWorkItemsChanged(invalidate);
  const unsubscribePush = (options.hub ?? realtimeHub).subscribe('board', (event) => {
    if (event.type === 'development-approvals-dirty') invalidate();
  });

  return {
    approvals: (processed) =>
      read(
        `approvals:${processed ? 'processed' : 'pending'}`,
        (store) => store.approvalsAsync(processed),
        approvalsCacheMs,
      ),
    confirmations: () =>
      read(
        'confirmations',
        (store) =>
          readConfirmations(
            store,
            (item) =>
              options.build
                ? withTimeout(
                    options.build.contains(item.integratedRevision ?? item.verificationRevision ?? ''),
                    BUILD_CHECK_TIMEOUT_MS,
                  )
                : Promise.resolve(false),
            now(),
          ),
        approvalsCacheMs,
      ),
    list: () =>
      readShared('list', async (store) => {
        const [items, executions] = await Promise.all([store.listAsync(), store.executionsAsync()]);
        const stageOf = stages(executions, buildCheck());
        return items.map((item) => listEntry(item, stageOf(item)));
      }),
    groups: () => readShared('groups', (store) => store.groupsAsync()),
    detail: (id) =>
      read(`detail:${id}`, async (store) => {
        try {
          const detail = await store.getAsync(id);
          return { ...detail, stage: stages(detail.executions, buildCheck())(detail.item) };
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('Unknown work item')) return null;
          throw error;
        }
      }),
    invalidate,
    buildSettled: () => builds?.settled() ?? Promise.resolve(),
    dispose: () => {
      unsubscribeWrites();
      unsubscribePush();
    },
  };
}
