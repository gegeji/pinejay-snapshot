import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { classifyStateCategory } from '../src/shared/storage/state-policy.js';
import {
  CHECKSUMS_FILENAME,
  EXCLUSION_RULES,
  MANIFEST_FILENAME,
  planSnapshot,
  type SnapshotManifest,
  sourcesFor,
  writeSnapshot,
} from './migration-snapshot.js';

let root: string;

function put(relative: string, content: string | Buffer = 'x'): string {
  const full = path.join(root, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function sources() {
  return sourcesFor({
    stateRoot: path.join(root, 'mac/state'),
    workspaceRoot: path.join(root, 'mac/workspaces'),
    configRoot: path.join(root, 'mac/config'),
    configHistoryDir: path.join(root, 'mac/config.git'),
    kbPath: path.join(root, 'kb'),
    hostConfigDir: path.join(root, 'dot-config'),
  });
}

function snapshotPaths(): string[] {
  return planSnapshot(sources())
    .entries.filter((entry) => entry.type !== 'dir')
    .map((entry) => entry.snapshotPath)
    .sort();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-migration-snapshot-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('exclusion rules', () => {
  it('name only real state-policy categories', () => {
    for (const rule of EXCLUSION_RULES)
      if (rule.stateCategory) expect(() => classifyStateCategory(rule.stateCategory!)).not.toThrow();
  });

  it('leave out credentials, caches, diagnostics, backups, browser profiles and runtime markers', () => {
    const codex = 'mac/state/v2-sessions/g1/sess-1/codex';
    put(`${codex}/sessions/rollout.jsonl`);
    put(`${codex}/config.toml`);
    put(`${codex}/logs_2.sqlite`);
    put(`${codex}/logs_2.sqlite-wal`);
    put(`${codex}/plugins/cache/a.json`);
    put(`${codex}/.tmp/clone/file`);
    put(`${codex}/shell_snapshots/s.sh`);
    put(`${codex}/models_cache.json`);
    fs.symlinkSync('/home/node/.codex-auth/auth.json', path.join(root, codex, 'auth.json'));
    put('mac/state/v2-sessions/g1/sess-1/.heartbeat');
    put('mac/state/v2-sessions/g1/sess-1/outbound.db.corrupt-20260525-213427');
    put('mac/state/codex-auth/auth.json');
    put('mac/state/agently-cli/master.key');
    put('mac/state/x-auth.json');
    put('mac/state/wechat/auth.json');
    put('mac/state/wechat/contexts.json');
    put('mac/state/x-browser-profile.pre-cleanup-20260820/Default/Cookies');
    put('mac/state/backups/v2-old.db');
    put('mac/state/chronicle/backups/c.db');
    put('mac/state/feed.db.pre-cutover-20260819');
    put('mac/state/v2.db.bak-20260505-193409');
    put('mac/state/storage-migration/manifest-1.json');
    put('mac/state/host-ready.json');
    put('mac/state/runtime.lock/owner');
    put('mac/state/nanoclaw.pid');
    put('mac/state/central.db', '');
    put('mac/state/install-id', 'id');
    put('mac/config/credentials.env', 'SECRET=1');
    put('mac/config/curation_rules.md');
    put('mac/workspaces/qa2_agent/.transcribe_models/m.bin');
    put('mac/workspaces/qa2_agent/.transcribe_deps/pkg/__init__.py');
    put('mac/workspaces/chronicle_agent/.venv-pdf/bin/python');
    put('mac/workspaces/qa_agent/opencli/node_modules/x/index.js');
    put('mac/workspaces/qa_agent/opencli/src/main.ts');
    put('mac/workspaces/feed_intel/.tool-output/o.txt');
    put('mac/workspaces/course_history_learning/.history_pdf_tools/p.py');
    put('mac/workspaces/qa_agent/notes.md');
    put('kb/epub/book.epub');
    put('kb/language/wordbank/entries.jsonl');
    put('kb/talk/t.typ');
    put('kb/Main.canvas');
    put('dot-config/wechat-credentials.json');
    put('dot-config/storage-roots.json');
    put('dot-config/sender-allowlist.json', '{}');

    expect(snapshotPaths()).toEqual([
      'config/curation_rules.md',
      'host-config/sender-allowlist.json',
      'knowledge-base/epub/book.epub',
      'knowledge-base/language/wordbank/entries.jsonl',
      'state/install-id',
      'state/v2-sessions/g1/sess-1/codex/config.toml',
      'state/v2-sessions/g1/sess-1/codex/sessions/rollout.jsonl',
      'state/wechat/contexts.json',
      'workspaces/qa_agent/notes.md',
      'workspaces/qa_agent/opencli/src/main.ts',
    ]);
    const plan = planSnapshot(sources());
    expect(Object.keys(plan.excluded).sort()).toEqual([
      'codex-caches',
      'codex-diagnostic-logs',
      'credentials',
      'empty-database-stubs',
      'host-runtime-markers',
      'live-sqlite-sidecar',
      'migration-artifacts',
      'old-backups',
      'rebuildable-workspace',
      'x-browser-profile',
    ]);
  });

  it('never follows a symlink out of a source', () => {
    put('outside/secret.txt', 'secret');
    fs.mkdirSync(path.join(root, 'mac/workspaces/g1'), { recursive: true });
    fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'mac/workspaces/g1/link'));
    const plan = planSnapshot(sources());
    expect(plan.entries.filter((entry) => entry.type === 'symlink').map((entry) => entry.snapshotPath)).toEqual([
      'workspaces/g1/link',
    ]);
    expect(snapshotPaths()).not.toContain('workspaces/g1/link/secret.txt');
  });
});

describe('writeSnapshot', () => {
  it('copies a database with its write-ahead log content, verifies it, and writes checksums sha256sum accepts', () => {
    const dbPath = path.join(root, 'mac/state/v2.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const writer = new Database(dbPath);
    writer.pragma('journal_mode = WAL');
    writer.exec('CREATE TABLE t (id TEXT)');
    writer.pragma('wal_checkpoint(TRUNCATE)');
    writer.pragma('wal_autocheckpoint = 0');
    writer.prepare(`INSERT INTO t VALUES ('only-in-wal')`).run();
    put('mac/workspaces/g1/notes with space.md', 'hello');
    put('kb/language/viewpoints/viewpoints.db', fs.readFileSync(dbPath));

    try {
      const out = path.join(root, 'snapshot');
      const authority = { assertOwned: vi.fn() };
      const manifest = writeSnapshot(planSnapshot(sources()), sources(), out, authority);

      expect(authority.assertOwned).toHaveBeenCalled();
      expect(manifest.failures).toEqual([]);
      expect(fs.existsSync(path.join(out, 'state/v2.db-wal'))).toBe(false);
      const copy = new Database(path.join(out, 'state/v2.db'), { readonly: true });
      expect(copy.prepare('SELECT id FROM t').all()).toEqual([{ id: 'only-in-wal' }]);
      copy.close();

      const stored = JSON.parse(fs.readFileSync(path.join(out, MANIFEST_FILENAME), 'utf8')) as SnapshotManifest;
      expect(stored.files.find((file) => file.path === 'state/v2.db')).toMatchObject({
        kind: 'sqlite',
        category: 'central-databases',
      });
      expect(stored.files.find((file) => file.path.endsWith('viewpoints.db'))?.kind).toBe('sqlite');
      // shasum -a 256 -c is the macOS equivalent of the server's sha256sum -c.
      execFileSync('shasum', ['-a', '256', '-c', '--quiet', CHECKSUMS_FILENAME], { cwd: out, stdio: 'pipe' });
    } finally {
      writer.close();
    }
  });

  it('refuses an existing snapshot directory and one inside a source', () => {
    put('mac/state/install-id', 'id');
    const authority = { assertOwned: vi.fn() };
    fs.mkdirSync(path.join(root, 'exists'));
    expect(() => writeSnapshot(planSnapshot(sources()), sources(), path.join(root, 'exists'), authority)).toThrow(
      /already exists/,
    );
    expect(() =>
      writeSnapshot(planSnapshot(sources()), sources(), path.join(root, 'mac/state/snap'), authority),
    ).toThrow(/inside source/);
  });
});
