import fs from 'node:fs';
import path from 'node:path';

import { STATE_CATEGORIES, type StateCategory } from './state-policy.js';

export interface StateReportEntry {
  categoryId: string;
  bytes: number;
  files: number;
  group: string | null;
  provider: string | null;
}

export interface UnclassifiedEntry {
  path: string;
  bytes: number;
}

export interface StateReport {
  roots: string[];
  totalBytes: number;
  classifiedBytes: number;
  unclassifiedBytes: number;
  byCategory: StateReportEntry[];
  byGroup: { group: string; bytes: number }[];
  topUnclassified: UnclassifiedEntry[];
  unreadable: string[];
}

interface CategoryRule {
  categoryId: string;
  match: RegExp;
}

const RULES: readonly CategoryRule[] = Object.freeze([
  { categoryId: 'provider-plugin-cache', match: /\/codex\/(plugins|cache|\.tmp|tmp)(\/|$)/ },
  { categoryId: 'provider-plugin-cache', match: /\/codex\/models_cache\.json$/ },
  { categoryId: 'provider-skills', match: /\/codex\/skills(\/|$)/ },
  { categoryId: 'provider-diagnostic-logs', match: /\/codex\/logs_\d+\.sqlite(-wal|-shm)?$/ },
  { categoryId: 'session-credentials', match: /\/codex\/auth\.json$/ },
  { categoryId: 'session-transcripts', match: /\/codex\/sessions(\/|$)/ },
  { categoryId: 'session-transcripts', match: /\/\.claude\/projects(\/|$)/ },
  {
    categoryId: 'session-databases',
    match: /\/(inbound|outbound)\.db(-wal|-shm)?$|\/codex\/(state|memories|goals)_\d+\.sqlite(-wal|-shm)?$/,
  },
  { categoryId: 'session-runtime-scratch', match: /\/v2-sessions\/[^/]+\/[^/]+\// },
  { categoryId: 'session-runtime-scratch', match: /\/v2-sessions\/[^/]+\/[^/]+$/ },
  { categoryId: 'browser-profile', match: /\/x-browser-profile(\/|$)/ },
  { categoryId: 'central-backups', match: /\/data\/backups(\/|$)/ },
  { categoryId: 'migration-artifacts', match: /\/data\/storage-migration(\/|$)/ },
  { categoryId: 'chronicle-store', match: /\/data\/chronicle(\/|$)/ },
  { categoryId: 'check-run-transcript-archive', match: /\/data\/transcript-archive(\/|$)/ },
  { categoryId: 'central-databases', match: /\/data\/[^/]+\.db(-wal|-shm)?$/ },
  {
    categoryId: 'integration-credentials',
    match: /\/data\/(x-auth\.json|wechat\/auth\.json|agently-cli\/(master\.key|bootstrap_token\.enc|config\.json))$/,
  },
  { categoryId: 'runtime-logs', match: /\/data\/[^/]+\.log$|\/data\/tts\/logs(\/|$)|^logs(\/|$)/ },
  { categoryId: 'stale-artifacts', match: /\/data\/[^/]+\.(bak|bak-[\d-]+)$|\.db\.bak[^/]*$/ },
  {
    categoryId: 'stale-artifacts',
    match: /\/data\/[^/]*-?\d{8}\.(json|md|log)$|\/data\/(gender-batches|uncertain-rows-context)\.json$/,
  },
  {
    categoryId: 'host-control-state',
    match:
      /\/data\/(install-id|host-start-cancelled|[^/]+\.(lock|sock|pid)(\/|$)|(host-ready|runtime-now|started-containers|circuit-breaker|telegram-pairings|ops-alerts-state|email-digest-state)\.json$)/,
  },
  {
    categoryId: 'host-control-state',
    match: /\/data\/(env|migrations|container-creation-receipts|tts|wechat|agently-cli)(\/|$)/,
  },
  { categoryId: 'group-workspace', match: /^groups\/[^/]+(\/|$)/ },
  { categoryId: 'instruction-history', match: /\/config\.git(\/|$)/ },
  { categoryId: 'installation-config', match: /\/\.nanoclaw\/config(\/|$)/ },
]);

export function classifyRelativePath(relativePath: string): string | null {
  return classify(relativePath);
}

function classify(relativePath: string): string | null {
  const normalized = relativePath.split(path.sep).join('/');
  const probe = `/${normalized}`;
  for (const rule of RULES) {
    if (rule.match.test(probe) || rule.match.test(normalized)) return rule.categoryId;
  }
  return null;
}

function groupOf(relativePath: string): string | null {
  const parts = relativePath.split(path.sep);
  const sessionIndex = parts.indexOf('v2-sessions');
  if (sessionIndex !== -1 && parts.length > sessionIndex + 1) return parts[sessionIndex + 1] ?? null;
  if (parts[0] === 'groups' && parts.length > 1) return parts[1] ?? null;
  return null;
}

function providerOf(relativePath: string): string | null {
  const parts = relativePath.split(path.sep);
  const sessionIndex = parts.indexOf('v2-sessions');
  if (sessionIndex === -1 || parts.length <= sessionIndex + 3) return null;
  const home = parts[sessionIndex + 3];
  return home === 'codex' || home === 'agent' ? home : null;
}

interface WalkAccumulator {
  totals: Map<string, StateReportEntry>;
  groups: Map<string, number>;
  unclassified: Map<string, number>;
  unreadable: string[];
  seenInodes: Set<string>;
  totalBytes: number;
  unclassifiedBytes: number;
}

function keyOf(categoryId: string, group: string | null, provider: string | null): string {
  return `${categoryId}\0${group ?? ''}\0${provider ?? ''}`;
}

function record(accumulator: WalkAccumulator, relativePath: string, bytes: number): void {
  accumulator.totalBytes += bytes;

  const categoryId = classify(relativePath);
  const group = groupOf(relativePath);
  const provider = providerOf(relativePath);

  if (categoryId === null) {
    accumulator.unclassifiedBytes += bytes;
    const parts = relativePath.split(path.sep);
    const bucket = parts.slice(0, Math.min(3, parts.length)).join('/');
    accumulator.unclassified.set(bucket, (accumulator.unclassified.get(bucket) ?? 0) + bytes);
    return;
  }

  const key = keyOf(categoryId, group, provider);
  const existing = accumulator.totals.get(key);
  if (existing) {
    existing.bytes += bytes;
    existing.files += 1;
  } else {
    accumulator.totals.set(key, { categoryId, bytes, files: 1, group, provider });
  }
  if (group !== null) accumulator.groups.set(group, (accumulator.groups.get(group) ?? 0) + bytes);
}

function walk(root: string, base: string, accumulator: WalkAccumulator): void {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      accumulator.unreadable.push(`${path.relative(base, current)}: ${(error as Error).message}`);
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch (error) {
        accumulator.unreadable.push(`${path.relative(base, full)}: ${(error as Error).message}`);
        continue;
      }
      if (stat.nlink > 1) {
        const inode = `${stat.dev}:${stat.ino}`;
        if (accumulator.seenInodes.has(inode)) continue;
        accumulator.seenInodes.add(inode);
      }
      record(accumulator, path.relative(base, full), stat.blocks * 512);
    }
  }
}

export function buildStateReport(checkoutRoot: string, extraRoots: string[] = []): StateReport {
  const roots = [
    path.join(checkoutRoot, 'data'),
    path.join(checkoutRoot, 'groups'),
    path.join(checkoutRoot, 'logs'),
    ...extraRoots,
  ].filter((root) => fs.existsSync(root));

  const accumulator: WalkAccumulator = {
    totals: new Map(),
    groups: new Map(),
    unclassified: new Map(),
    unreadable: [],
    seenInodes: new Set(),
    totalBytes: 0,
    unclassifiedBytes: 0,
  };
  for (const root of roots) walk(root, checkoutRoot, accumulator);

  const byCategory = [...accumulator.totals.values()].sort((a, b) => b.bytes - a.bytes);
  return {
    roots: roots.map((root) => path.relative(checkoutRoot, root) || root),
    totalBytes: accumulator.totalBytes,
    classifiedBytes: accumulator.totalBytes - accumulator.unclassifiedBytes,
    unclassifiedBytes: accumulator.unclassifiedBytes,
    byCategory,
    byGroup: [...accumulator.groups.entries()]
      .map(([group, bytes]) => ({ group, bytes }))
      .sort((a, b) => b.bytes - a.bytes),
    topUnclassified: [...accumulator.unclassified.entries()]
      .map(([p, bytes]) => ({ path: p, bytes }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 15),
    unreadable: accumulator.unreadable,
  };
}

export function ruleCategoryIds(): string[] {
  return [...new Set(RULES.map((rule) => rule.categoryId))];
}

export function policyCategory(categoryId: string): StateCategory | undefined {
  return STATE_CATEGORIES.find((category) => category.id === categoryId);
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}
