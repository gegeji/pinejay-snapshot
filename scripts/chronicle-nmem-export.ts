import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { CHRONICLE_DB_PATH } from '../src/shared/config.js';
import {
  buildNmemProjection,
  PROJECTION_ID,
  RETIRED_PROJECTION_ID,
  staleProjectionIds,
  type Projection,
} from '../src/extensions/chronicle/db/nmem-projection.js';

const execFileAsync = promisify(execFile);
export type NmemCall = (args: string[]) => Promise<Record<string, any>>;
const ALL_LAYERS = ['entities', 'occurrences', 'links'];
export interface Options {
  db: string;
  dryRun: boolean;
  limit?: number;
  space: string;
  layers: Set<string>;
  concurrency: number;
}

export function parseArgs(argv: string[]): Options {
  const o: Options = {
    db: CHRONICLE_DB_PATH,
    dryRun: false,
    space: 'chronicle',
    layers: new Set(ALL_LAYERS),
    concurrency: 6,
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--dry-run') {
      o.dryRun = true;
      continue;
    }
    const value = argv[++i];
    if (!value) throw new Error('Missing value for ' + key);
    if (key === '--db') o.db = value;
    else if (key === '--space') o.space = value;
    else if (key === '--layers') {
      o.layers = new Set(value.split(','));
      if ([...o.layers].some((v) => !ALL_LAYERS.includes(v))) throw new Error('Use layers entities,occurrences,links');
    } else if (key === '--limit' || key === '--concurrency') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) throw new Error(key + ' must be a positive integer');
      if (key === '--limit') o.limit = n;
      else o.concurrency = n;
    } else throw new Error('Unknown argument: ' + key);
  }
  return o;
}

async function nmem(args: string[]): Promise<Record<string, any>> {
  // The CLI omits the REST state filter. Use the same configured server and
  // credentials for this read so archived projections enter the inventory too.
  if (args[0] === 'm' && args[1] === 'list' && args.includes('--state')) {
    const { stdout } = await execFileAsync('nmem', ['config', 'get-url']);
    const configPath = path.join(homedir(), '.nowledge-mem', 'config.json');
    const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
    const key = process.env.NMEM_API_KEY ?? config.apiKey ?? config.api_key;
    const limit = Number(args[args.indexOf('-n') + 1]);
    const memories: any[] = [];
    let total = 0;
    do {
      const url = new URL(stdout.trim().replace(/\/$/, '') + '/memories');
      url.search = new URLSearchParams({
        space_id: args[args.indexOf('--space') + 1],
        state: 'all',
        limit: String(Math.min(100, limit - memories.length)),
        offset: String(memories.length),
      }).toString();
      const response = await fetch(url, {
        headers: key ? { Authorization: `Bearer ${key}`, 'X-NMEM-API-Key': key } : {},
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw new Error('NMEM inventory HTTP ' + response.status);
      const page = (await response.json()) as any;
      if (!Array.isArray(page.memories) || !Number.isInteger(page.pagination?.total))
        throw new Error('NMEM inventory is unreadable');
      total = page.pagination.total;
      memories.push(...page.memories);
      if (!page.memories.length) break;
    } while (memories.length < Math.min(limit, total));
    return { memories, total };
  }
  const { stdout } = await execFileAsync('nmem', ['--json', ...args], { maxBuffer: 64 * 1024 * 1024 });
  const result = stdout.trim() ? JSON.parse(stdout) : {};
  if (result.ok === false || result.error) throw new Error(String(result.error ?? 'NMEM rejected operation'));
  return result;
}

async function pool<T>(rows: T[], concurrency: number, fn: (row: T) => Promise<void>): Promise<void> {
  let next = 0;
  const errors: unknown[] = [];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
      while (next < rows.length) {
        const row = rows[next++];
        try {
          await fn(row);
        } catch (error) {
          errors.push(error);
        }
      }
    }),
  );
  if (errors.length) throw new AggregateError(errors, errors.length + ' NMEM operations failed; cleanup was not run');
}

async function listMemories(call: NmemCall, space: string) {
  const first = await call(['m', 'list', '--space', space, '--state', 'all', '-n', '1']);
  const total = Number(first.total);
  if (!Number.isInteger(total) || total < 0) throw new Error('NMEM list did not return a total');
  if (!total) return [];
  const all = await call(['m', 'list', '--space', space, '--state', 'all', '-n', String(total)]);
  if (!Array.isArray(all.memories) || all.memories.length !== Number(all.total))
    throw new Error('NMEM returned an incomplete memory list; cleanup refused');
  return all.memories as Array<{ id: string; source?: string }>;
}

export async function exportProjection(projection: Projection, opts: Options, call: NmemCall = nmem): Promise<void> {
  const memories = projection.memories.filter((m) => opts.layers.has(m.layer));
  const selected = new Set(memories.map((m) => m.id));
  const links = opts.layers.has('links')
    ? projection.links.filter((l) => selected.has(l.source) && selected.has(l.target))
    : [];
  console.log(
    JSON.stringify({ space: opts.space, memories: memories.length, links: links.length, dryRun: opts.dryRun }),
  );
  if (opts.dryRun) return;
  await call(['status']);
  const spaces = await call(['spaces', 'list']);
  const rows = Array.isArray(spaces) ? spaces : spaces.spaces;
  if (!Array.isArray(rows)) throw new Error('NMEM spaces list is unreadable');
  if (!rows.some((s: { id: string }) => s.id === opts.space)) {
    await call([
      'spaces',
      'create',
      'Chronicle',
      '--id',
      opts.space,
      '--description',
      'Chronicle 陈述视图的派生投影',
      '--retrieval-mode',
      'strict',
    ]);
  }
  const complete = opts.limit === undefined && ALL_LAYERS.every((l) => opts.layers.has(l));
  const existing = complete ? await listMemories(call, opts.space) : [];
  await pool(memories, opts.concurrency, async (m) => {
    await call([
      'm',
      'add',
      m.content,
      '--id',
      m.id,
      '-t',
      m.title,
      '--space',
      opts.space,
      '--unit-type',
      'context',
      '-i',
      '0.4',
      '-s',
      'chronicle-export',
      '-l',
      'chronicle',
      '-l',
      m.layer,
    ]);
  });
  await pool(links, opts.concurrency, async (l) => {
    await call([
      'm',
      'link',
      'add',
      l.source,
      l.target,
      '--type',
      l.type,
      '--reason',
      l.reason,
      '--strength',
      '0.7',
      '--space',
      opts.space,
    ]);
  });
  if (!complete) return;

  const pairs = new Set(links.map((l) => l.source + ':' + l.target));
  const staleEdges: string[] = [];
  await pool(
    existing.filter((m) => m.source === 'chronicle-export' && PROJECTION_ID.test(m.id)),
    opts.concurrency,
    async (memory) => {
      const result = await call([
        'm',
        'link',
        'list',
        memory.id,
        '--direction',
        'out',
        '--space',
        opts.space,
        '-n',
        '10000',
      ]);
      if (!Array.isArray(result.relations) || result.relations.length >= 10000)
        throw new Error('Incomplete link list; cleanup refused');
      for (const r of result.relations) {
        if (
          r.source_space_id === opts.space &&
          r.target_space_id === opts.space &&
          PROJECTION_ID.test(r.source_memory_id) &&
          PROJECTION_ID.test(r.target_memory_id) &&
          !pairs.has(r.source_memory_id + ':' + r.target_memory_id)
        )
          staleEdges.push(r.id);
      }
    },
  );
  await pool(staleEdges, opts.concurrency, async (id) => {
    await call(['m', 'link', 'delete', id]);
  });
  const stale = staleProjectionIds(existing, projection);
  for (let i = 0; i < stale.length; i += 100) {
    await call(['m', 'delete', ...stale.slice(i, i + 100), '--space', opts.space, '--force']);
  }
  const remaining = await listMemories(call, opts.space);
  if (remaining.some((m) => m.source === 'chronicle-export' && RETIRED_PROJECTION_ID.test(m.id)))
    throw new Error('Retired projection memories remain');
  const staleIds = new Set(stale);
  if (remaining.some((m) => staleIds.has(m.id)))
    throw new Error('Removed projection memories remain in the complete inventory');
  console.log(JSON.stringify({ removedMemories: stale.length, removedLinks: staleEdges.length, complete: true }));
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const db = new Database(opts.db, { readonly: true, fileMustExist: true });
  let projection: Projection;
  try {
    projection = buildNmemProjection(db, opts.limit);
  } finally {
    db.close();
  }
  await exportProjection(projection, opts);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
