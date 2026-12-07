#!/usr/bin/env tsx
/**
 * Inventory every checkout-`.env` key, its production readers, and its
 * destination class.
 *
 * This script's mandate: inventory every `.env` key, production reader, setup
 * writer, default and current value, and classify each key into exactly one
 * destination.
 *
 * A SCRIPT, not a one-off document. The inventory's whole value is that it
 * stays true — a hand-written table is accurate on the day it is written and
 * silently wrong by the time anyone acts on it, which is the same failure the
 * `123/939` dependency figure had before it was replaced with a
 * reproducible command.
 *
 * Reports only. It reads no secret values: for keys classified as credentials it
 * prints presence and length, never content, because an inventory that leaks the
 * thing it is inventorying is worse than no inventory.
 *
 * Usage:
 *   pnpm exec tsx scripts/env-inventory.ts
 *   pnpm exec tsx scripts/env-inventory.ts --json
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const PROJECT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

type Destination = 'bootstrap' | 'revisioned-config' | 'credential-store';

interface KeyRow {
  key: string;
  destination: Destination;
  rationale: string;
  presentInEnvFile: boolean;
  valueLength: number | null;
  readers: string[];
}

const BOOTSTRAP_KEYS = new Set(['NANOCLAW_CONFIG_ROOT', 'NANOCLAW_CODE_ROOT', 'TZ']);

const CREDENTIAL_MARKERS = [/TOKEN/i, /SECRET/i, /_KEY$/i, /API_KEY/i, /PASSWORD/i, /CREDENTIAL/i, /OAUTH/i];

function classify(key: string): { destination: Destination; rationale: string } {
  if (BOOTSTRAP_KEYS.has(key)) {
    return { destination: 'bootstrap', rationale: 'needed before SQLite opens' };
  }
  if (CREDENTIAL_MARKERS.some((re) => re.test(key))) {
    return { destination: 'credential-store', rationale: 'name marks it a secret; SQLite stores only a reference' };
  }
  return { destination: 'revisioned-config', rationale: 'structured setting with an activation policy' };
}

function readEnvKeys(envPath: string): Map<string, string> {
  const found = new Map<string, string>();
  if (!fs.existsSync(envPath)) return found;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match || line.trimStart().startsWith('#')) continue;
    found.set(match[1]!, match[2] ?? '');
  }
  return found;
}

function findReaders(root: string, key: string): string[] {
  const hits: string[] = [];
  const skip = new Set(['node_modules', '.git', 'dist', 'data', 'logs', 'web', 'coverage']);
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!/\.(ts|tsx|sh)$/.test(entry.name) || entry.name.endsWith('.test.ts')) continue;
      try {
        if (fs.readFileSync(full, 'utf8').includes(key)) hits.push(path.relative(root, full));
      } catch {
        continue;
      }
    }
  }
  return hits.sort();
}

function main(): void {
  const asJson = process.argv.includes('--json');
  const envPath = path.join(PROJECT_ROOT, '.env');
  const present = readEnvKeys(envPath);

  const rows: KeyRow[] = [];
  for (const [key, value] of [...present].sort(([a], [b]) => a.localeCompare(b))) {
    const { destination, rationale } = classify(key);
    rows.push({
      key,
      destination,
      rationale,
      presentInEnvFile: true,
      valueLength: destination === 'credential-store' ? value.length : null,
      readers: findReaders(PROJECT_ROOT, key),
    });
  }

  if (asJson) {
    console.log(JSON.stringify({ envPath, keyCount: rows.length, rows }, null, 2));
    return;
  }

  const byDestination = new Map<Destination, KeyRow[]>();
  for (const row of rows) {
    const list = byDestination.get(row.destination) ?? [];
    list.push(row);
    byDestination.set(row.destination, list);
  }

  console.log(`checkout .env: ${envPath}`);
  console.log(`keys: ${rows.length}`);
  console.log('');
  for (const destination of ['bootstrap', 'revisioned-config', 'credential-store'] as Destination[]) {
    const list = byDestination.get(destination) ?? [];
    console.log(`## ${destination} (${list.length})`);
    for (const row of list) {
      const value = row.valueLength === null ? '' : `  [redacted, ${row.valueLength} chars]`;
      console.log(`  ${row.key}${value}`);
      console.log(`      why: ${row.rationale}`);
      console.log(`      readers: ${row.readers.length === 0 ? 'none found' : row.readers.join(', ')}`);
    }
    console.log('');
  }
  console.log('No key was moved. Readers switch by category after this inventory is agreed.');
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith('env-inventory.ts')) main();
