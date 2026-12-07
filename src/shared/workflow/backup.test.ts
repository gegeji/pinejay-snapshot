import Database from 'better-sqlite3';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { acquireHostMaintenanceLease } from '../host-runtime/maintenance-lock.js';

import {
  checkCentralDbHealth,
  checkConfigFileHealth,
  checkEnvFileHealth,
  resolveRestoreDestination,
  runBackup,
  runRestore,
  validateArchiveEntryNames,
} from './backup.js';
import type { BackupRoots } from './backup.js';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCentralDb(dbPath: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE agent_groups (id TEXT PRIMARY KEY, name TEXT);`);
  db.prepare(`INSERT INTO agent_groups (id, name) VALUES ('g1', 'test group')`).run();
  db.close();
}

function makeSessionDb(dbPath: string, table = 'messages_in'): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, body TEXT);`);
  db.prepare(`INSERT INTO ${table} (id, body) VALUES ('m1', 'hello')`).run();
  db.close();
}

function fixtureRoots(root: string): BackupRoots {
  return { dataDir: path.join(root, 'data'), configDir: path.join(root, 'config') };
}

describe('validateArchiveEntryNames', () => {
  it('accepts well-formed entries from a real archive listing', () => {
    const names = ['./', './central/', './central/v2.db', './manifest.json', './sessions/g1/s1/inbound.db'];
    expect(validateArchiveEntryNames(names)).toEqual({ ok: true });
  });

  it('rejects an absolute path entry', () => {
    const result = validateArchiveEntryNames(['./central/v2.db', '/etc/passwd']);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/absolute path/);
  });

  it('rejects a path-traversal segment', () => {
    const result = validateArchiveEntryNames(['./central/v2.db', '../../etc/passwd']);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/traversal segment/);
  });

  it('rejects an entry outside the known category prefixes', () => {
    const result = validateArchiveEntryNames(['./manifest.json', './evil.txt']);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/unrecognized entry/);
  });
});

describe('resolveRestoreDestination', () => {
  const roots: BackupRoots = { dataDir: '/tmp/nanoclaw-test/data', configDir: '/tmp/nanoclaw-test/config' };

  it('allows the development database but rejects arbitrary central filenames', () => {
    expect(resolveRestoreDestination('central-db', 'development.sqlite', roots)).toBe(
      path.join(roots.dataDir, 'development.sqlite'),
    );
    expect(() => resolveRestoreDestination('central-db', 'other.sqlite', roots)).toThrow(
      /expected central DB filename/,
    );
    expect(() => resolveRestoreDestination('central-db', 'development.sqlite-wal', roots)).toThrow(
      /expected central DB filename/,
    );
  });

  it('resolves a well-formed session-db relPath under dataDir', () => {
    const dest = resolveRestoreDestination('session-db', 'v2-sessions/g1/s1/inbound.db', roots);
    expect(dest).toBe(path.join(roots.dataDir, 'v2-sessions/g1/s1/inbound.db'));
  });

  it('resolves a config relPath under configDir, not dataDir', () => {
    const dest = resolveRestoreDestination('config', 'mount-allowlist.json', roots);
    expect(dest).toBe(path.join(roots.configDir, 'mount-allowlist.json'));
  });

  it('rejects an absolute relPath (would silently discard the target root)', () => {
    expect(() => resolveRestoreDestination('central-db', '/etc/passwd', roots)).toThrow(/unsafe manifest relPath/);
  });

  it('rejects a relPath that resolves outside the target root via ..', () => {
    expect(() => resolveRestoreDestination('central-db', '../../etc/passwd', roots)).toThrow(/escapes target root/);
  });

  it('rejects an empty relPath', () => {
    expect(() => resolveRestoreDestination('config', '', roots)).toThrow(/unsafe manifest relPath/);
  });

  it('rejects a session-db entry whose relPath is actually the central DB filename', () => {
    expect(() => resolveRestoreDestination('session-db', 'v2.db', roots)).toThrow(/not a recognized session DB path/);
  });

  it('rejects a central-db entry whose relPath is actually a session DB path', () => {
    expect(() => resolveRestoreDestination('central-db', 'v2-sessions/g1/s1/inbound.db', roots)).toThrow(
      /does not match the expected central DB filename/,
    );
  });

  it('rejects a config entry whose relPath is not one of the allowlisted config filenames', () => {
    expect(() => resolveRestoreDestination('config', 'not-an-allowlisted-file.json', roots)).toThrow(
      /not an allowlisted config file/,
    );
  });
});

describe('runBackup', () => {
  it('archives the central DB, session DBs, and allowlisted config files with a manifest', () => {
    const root = tmpDir('nanoclaw-backup-happy-');
    const roots = fixtureRoots(root);
    makeCentralDb(path.join(roots.dataDir, 'v2.db'));
    makeSessionDb(path.join(roots.dataDir, 'v2-sessions', 'g1', 's1', 'inbound.db'));
    makeSessionDb(path.join(roots.dataDir, 'v2-sessions', 'g1', 's1', 'outbound.db'), 'messages_out');
    fs.mkdirSync(roots.configDir, { recursive: true });
    fs.writeFileSync(path.join(roots.configDir, 'mount-allowlist.json'), JSON.stringify({ allowedRoots: [] }));
    fs.mkdirSync(path.join(roots.dataDir, 'v2-sessions', 'g1', 's1', 'inbox', 'msg1'), { recursive: true });
    fs.writeFileSync(path.join(roots.dataDir, 'v2-sessions', 'g1', 's1', 'inbox', 'msg1', 'photo.jpg'), 'binary');

    const result = runBackup({ cwd: root }, { dataDir: roots.dataDir, configDir: roots.configDir });

    expect(result.severity).toBe('pass');
    const archivePath = result.details?.archivePath as string;
    expect(fs.existsSync(archivePath)).toBe(true);
    expect(path.basename(archivePath)).toMatch(/^nanoclaw-backup-\d{8}-\d{6}\.tar\.gz$/);

    const listing = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
    expect(listing).toContain('central/v2.db');
    expect(listing).toContain('sessions/g1/s1/inbound.db');
    expect(listing).toContain('sessions/g1/s1/outbound.db');
    expect(listing).toContain('config/mount-allowlist.json');
    expect(listing).toContain('manifest.json');
    expect(listing).not.toContain('photo.jpg');

    const entries = result.details?.entries as Array<{ category: string }>;
    expect(entries.map((e) => e.category).sort()).toEqual(['central-db', 'config', 'session-db', 'session-db'].sort());
  });

  it('excludes .env and records it as a skipped secret', () => {
    const root = tmpDir('nanoclaw-backup-secrets-');
    const roots = fixtureRoots(root);
    makeCentralDb(path.join(roots.dataDir, 'v2.db'));
    fs.writeFileSync(path.join(root, '.env'), 'TELEGRAM_BOT_TOKEN=super-secret-value\n');

    const result = runBackup({ cwd: root }, { dataDir: roots.dataDir, configDir: roots.configDir });

    expect(result.severity).toBe('pass');
    const archivePath = result.details?.archivePath as string;
    const listing = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
    expect(listing).not.toContain('.env');
    const skippedSecrets = result.details?.skippedSecrets as string[];
    expect(skippedSecrets.join(' ')).toContain('.env');
    expect(JSON.stringify(result)).not.toContain('super-secret-value');
  });

  it('warns instead of failing when there is nothing to back up', () => {
    const root = tmpDir('nanoclaw-backup-empty-');
    const roots = fixtureRoots(root);

    const result = runBackup({ cwd: root }, { dataDir: roots.dataDir, configDir: roots.configDir });

    expect(result.severity).toBe('warning');
    expect(result.reason).toContain('nothing to back up');
  });

  it('backs up successfully when the output directory name contains a single quote', () => {
    const root = tmpDir('nanoclaw-backup-quote-');
    const roots = fixtureRoots(root);
    makeCentralDb(path.join(roots.dataDir, 'v2.db'));
    const outDir = path.join(root, "weird'dir");
    fs.mkdirSync(outDir, { recursive: true });

    const result = runBackup({ cwd: root }, { dataDir: roots.dataDir, configDir: roots.configDir, outDir });

    expect(result.severity).toBe('pass');
    const copyErrors = (result.details?.copyErrors as string[] | undefined) ?? [];
    expect(copyErrors).toEqual([]);
    const archivePath = result.details?.archivePath as string;
    expect(fs.existsSync(archivePath)).toBe(true);
    const entries = result.details?.entries as Array<{ category: string }>;
    expect(entries.some((e) => e.category === 'central-db')).toBe(true);

    const listing = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
    expect(listing).toContain('central/v2.db');
  });
});

describe('runRestore', () => {
  it('backs up and restores development state, including pending WAL writes, without copying unrelated files', () => {
    const sourceRoot = tmpDir('nanoclaw-development-backup-');
    const targetRoot = tmpDir('nanoclaw-development-restore-');
    const source = fixtureRoots(sourceRoot);
    const target = fixtureRoots(targetRoot);
    fs.mkdirSync(source.dataDir, { recursive: true });
    const db = new Database(path.join(source.dataDir, 'development.sqlite'));
    db.pragma('journal_mode = WAL');
    db.exec(
      "CREATE TABLE work_items(id TEXT PRIMARY KEY, payload TEXT); INSERT INTO work_items VALUES ('DEV-1', 'preserved report');",
    );
    fs.writeFileSync(path.join(source.dataDir, 'unrelated.sqlite'), 'not included');
    try {
      const backup = runBackup({ cwd: sourceRoot }, { dataDir: source.dataDir, configDir: source.configDir });
      expect(backup.severity).toBe('pass');
      const archive = backup.details?.archivePath as string;
      const listing = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
      expect(listing).toContain('central/development.sqlite');
      expect(listing).not.toContain('unrelated.sqlite');
      expect(listing).not.toContain('development.sqlite-wal');
      const restored = runRestore({ cwd: targetRoot }, archive, {
        yes: true,
        dataDir: target.dataDir,
        configDir: target.configDir,
      });
      expect(restored.severity).toBe('pass');
      const copy = new Database(path.join(target.dataDir, 'development.sqlite'), { readonly: true });
      try {
        expect(copy.prepare('SELECT payload FROM work_items WHERE id=?').get('DEV-1')).toEqual({
          payload: 'preserved report',
        });
      } finally {
        copy.close();
      }
    } finally {
      db.close();
      fs.rmSync(sourceRoot, { recursive: true, force: true });
      fs.rmSync(targetRoot, { recursive: true, force: true });
    }
  });
  function makeArchive(root: string): { roots: BackupRoots; archivePath: string } {
    const roots = fixtureRoots(root);
    makeCentralDb(path.join(roots.dataDir, 'v2.db'));
    makeSessionDb(path.join(roots.dataDir, 'v2-sessions', 'g1', 's1', 'inbound.db'));
    fs.mkdirSync(roots.configDir, { recursive: true });
    fs.writeFileSync(path.join(roots.configDir, 'mount-allowlist.json'), JSON.stringify({ allowedRoots: [] }));
    const backupResult = runBackup({ cwd: root }, { dataDir: roots.dataDir, configDir: roots.configDir });
    return { roots, archivePath: backupResult.details?.archivePath as string };
  }

  it('dry-runs by default and changes nothing on disk', () => {
    const sourceRoot = tmpDir('nanoclaw-restore-src-');
    const { archivePath } = makeArchive(sourceRoot);

    const targetRoot = tmpDir('nanoclaw-restore-dry-target-');
    const targetRoots = fixtureRoots(targetRoot);

    const result = runRestore({ cwd: targetRoot }, archivePath, {
      dataDir: targetRoots.dataDir,
      configDir: targetRoots.configDir,
    });

    expect(result.severity).toBe('pass');
    expect(result.details?.dryRun).toBe(true);
    expect(fs.existsSync(path.join(targetRoots.dataDir, 'v2.db'))).toBe(false);
  });

  it('restores files with --yes and takes a pre-restore snapshot first', () => {
    const sourceRoot = tmpDir('nanoclaw-restore-src2-');
    const { archivePath } = makeArchive(sourceRoot);

    const targetRoot = tmpDir('nanoclaw-restore-apply-target-');
    const targetRoots = fixtureRoots(targetRoot);
    makeCentralDb(path.join(targetRoots.dataDir, 'v2.db'));

    const result = runRestore({ cwd: targetRoot }, archivePath, {
      yes: true,
      dataDir: targetRoots.dataDir,
      configDir: targetRoots.configDir,
    });

    expect(result.severity).toBe('pass');
    expect(fs.existsSync(path.join(targetRoots.dataDir, 'v2.db'))).toBe(true);
    expect(fs.existsSync(path.join(targetRoots.dataDir, 'v2-sessions', 'g1', 's1', 'inbound.db'))).toBe(true);
    expect(fs.existsSync(path.join(targetRoots.configDir, 'mount-allowlist.json'))).toBe(true);

    const snapshotPath = result.details?.preRestoreSnapshot as string;
    expect(snapshotPath).toMatch(/pre-restore/);
    expect(fs.existsSync(snapshotPath)).toBe(true);
  });

  it.each([false, true])('blocks restore on snapshot failure, including partial backups (%s)', (partial) => {
    const sourceRoot = tmpDir('nanoclaw-restore-snapshot-source-');
    const targetRoot = tmpDir('nanoclaw-restore-snapshot-target-');
    try {
      const { archivePath } = makeArchive(sourceRoot);
      const roots = fixtureRoots(targetRoot);
      fs.mkdirSync(roots.dataDir, { recursive: true });
      const liveDb = path.join(roots.dataDir, 'v2.db');
      const original = Buffer.from('existing database cannot be opened by SQLite');
      fs.writeFileSync(liveDb, original);
      const config = path.join(roots.configDir, 'mount-allowlist.json');
      if (partial) {
        fs.mkdirSync(roots.configDir, { recursive: true });
        fs.writeFileSync(config, '{"allowedRoots":["preserve-me"]}');
      }

      const result = runRestore({ cwd: targetRoot }, archivePath, { yes: true, ...roots });

      expect(result.severity).toBe('block');
      expect(result.reason).toContain('could not snapshot current state');
      expect(fs.readFileSync(liveDb)).toEqual(original);
      expect(fs.existsSync(path.join(roots.dataDir, 'v2-sessions', 'g1', 's1', 'inbound.db'))).toBe(false);
      if (partial) expect(fs.readFileSync(config, 'utf8')).toBe('{"allowedRoots":["preserve-me"]}');
      else expect(fs.existsSync(config)).toBe(false);
    } finally {
      fs.rmSync(sourceRoot, { recursive: true, force: true });
      fs.rmSync(targetRoot, { recursive: true, force: true });
    }
  });

  it('restores into an empty target when there is no previous state to snapshot', () => {
    const sourceRoot = tmpDir('nanoclaw-restore-empty-source-');
    const targetRoot = tmpDir('nanoclaw-restore-empty-target-');
    try {
      const { archivePath } = makeArchive(sourceRoot);
      const roots = fixtureRoots(targetRoot);
      const result = runRestore({ cwd: targetRoot }, archivePath, { yes: true, ...roots });
      expect(result.severity).toBe('pass');
      const db = new Database(path.join(roots.dataDir, 'v2.db'), { readonly: true });
      try {
        expect(db.prepare('SELECT id FROM agent_groups').all()).toEqual([{ id: 'g1' }]);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(sourceRoot, { recursive: true, force: true });
      fs.rmSync(targetRoot, { recursive: true, force: true });
    }
  });

  it('removes the replaced database write-ahead log so it is not replayed onto the restored file', () => {
    const sourceRoot = tmpDir('nanoclaw-restore-wal-src-');
    const { archivePath } = makeArchive(sourceRoot);

    const targetRoot = tmpDir('nanoclaw-restore-wal-target-');
    const targetRoots = fixtureRoots(targetRoot);
    const liveDb = path.join(targetRoots.dataDir, 'v2.db');
    const scratchDb = path.join(targetRoot, 'scratch', 'v2.db');
    makeCentralDb(scratchDb);
    const writer = new Database(scratchDb);
    writer.pragma('wal_autocheckpoint = 0');
    writer.prepare(`INSERT INTO agent_groups (id, name) VALUES ('stale', 'from the replaced database')`).run();
    fs.mkdirSync(targetRoots.dataDir, { recursive: true });
    fs.copyFileSync(scratchDb, liveDb);
    fs.copyFileSync(`${scratchDb}-wal`, `${liveDb}-wal`);
    writer.close();

    const result = runRestore({ cwd: targetRoot }, archivePath, {
      yes: true,
      dataDir: targetRoots.dataDir,
      configDir: targetRoots.configDir,
    });

    expect(result.severity).toBe('pass');
    expect(fs.existsSync(`${liveDb}-wal`)).toBe(false);
    expect(fs.existsSync(`${liveDb}-shm`)).toBe(false);
    const restored = new Database(liveDb, { readonly: true });
    expect(restored.prepare(`SELECT id FROM agent_groups ORDER BY id`).all()).toEqual([{ id: 'g1' }]);
    restored.close();
  });

  it('rejects a missing archive path', () => {
    const targetRoot = tmpDir('nanoclaw-restore-missing-');
    const result = runRestore({ cwd: targetRoot }, path.join(targetRoot, 'nope.tar.gz'));
    expect(result.severity).toBe('block');
  });

  it('rejects an archive containing entries outside the known category prefixes', () => {
    const stageRoot = tmpDir('nanoclaw-restore-foreign-stage-');
    fs.writeFileSync(path.join(stageRoot, 'evil.txt'), 'not a nanoclaw backup');
    const archivePath = path.join(tmpDir('nanoclaw-restore-foreign-archive-'), 'foreign.tar.gz');
    execFileSync('tar', ['-czf', archivePath, '-C', stageRoot, 'evil.txt'], { stdio: ['ignore', 'ignore', 'pipe'] });

    const targetRoot = tmpDir('nanoclaw-restore-foreign-target-');
    const result = runRestore({ cwd: targetRoot }, archivePath, { yes: true });

    expect(result.severity).toBe('block');
    expect(result.reason).toContain('failed validation');
  });

  it('rejects a manifest whose relPath escapes the target root even inside an otherwise well-formed archive', () => {
    const stageRoot = tmpDir('nanoclaw-restore-evil-manifest-stage-');
    fs.mkdirSync(path.join(stageRoot, 'config'), { recursive: true });
    fs.writeFileSync(path.join(stageRoot, 'config', 'mount-allowlist.json'), '{}');
    const manifest = {
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      entries: [
        {
          category: 'config',
          arcPath: 'config/mount-allowlist.json',
          relPath: '../../etc/cron.d/evil',
          sizeBytes: 2,
        },
      ],
      skippedSecrets: [],
    };
    fs.writeFileSync(path.join(stageRoot, 'manifest.json'), JSON.stringify(manifest));
    const archivePath = path.join(tmpDir('nanoclaw-restore-evil-manifest-archive-'), 'evil-manifest.tar.gz');
    execFileSync('tar', ['-czf', archivePath, '-C', stageRoot, '.'], { stdio: ['ignore', 'ignore', 'pipe'] });

    const targetRoot = tmpDir('nanoclaw-restore-evil-manifest-target-');
    const targetRoots = fixtureRoots(targetRoot);
    const result = runRestore({ cwd: targetRoot }, archivePath, {
      yes: true,
      dataDir: targetRoots.dataDir,
      configDir: targetRoots.configDir,
    });

    expect(result.severity).toBe('block');
    expect(result.reason).toMatch(/escapes target root/);
    expect(fs.existsSync(path.join(targetRoot, '..', 'etc', 'cron.d', 'evil'))).toBe(false);
  });

  it('refuses to restore through a symlink pre-planted at the destination path', () => {
    const sourceRoot = tmpDir('nanoclaw-restore-dest-symlink-src-');
    const { archivePath } = makeArchive(sourceRoot);

    const targetRoot = tmpDir('nanoclaw-restore-dest-symlink-target-');
    const targetRoots = fixtureRoots(targetRoot);
    fs.mkdirSync(targetRoots.configDir, { recursive: true });

    const sensitivePath = path.join(targetRoot, 'sensitive.txt');
    fs.writeFileSync(sensitivePath, 'do not overwrite me');

    const destPath = path.join(targetRoots.configDir, 'mount-allowlist.json');
    fs.symlinkSync(sensitivePath, destPath);

    const result = runRestore({ cwd: targetRoot }, archivePath, {
      yes: true,
      dataDir: targetRoots.dataDir,
      configDir: targetRoots.configDir,
    });

    const errors = (result.details?.errors as string[] | undefined) ?? [];
    expect(errors.some((e) => e.includes('refusing to restore through a symlink'))).toBe(true);
    expect(fs.readFileSync(sensitivePath, 'utf8')).toBe('do not overwrite me');
    expect(fs.lstatSync(destPath).isSymbolicLink()).toBe(true);
  });

  it('refuses to restore through a symlink pre-planted at an INTERMEDIATE directory in destPath', () => {
    const sourceRoot = tmpDir('nanoclaw-restore-mid-symlink-src-');
    const { archivePath } = makeArchive(sourceRoot);

    const targetRoot = tmpDir('nanoclaw-restore-mid-symlink-target-');
    const targetRoots = fixtureRoots(targetRoot);
    fs.mkdirSync(targetRoots.dataDir, { recursive: true });

    const outsideDir = tmpDir('nanoclaw-restore-mid-symlink-outside-');

    const sessionsPath = path.join(targetRoots.dataDir, 'v2-sessions');
    fs.symlinkSync(outsideDir, sessionsPath);

    const result = runRestore({ cwd: targetRoot }, archivePath, {
      yes: true,
      dataDir: targetRoots.dataDir,
      configDir: targetRoots.configDir,
    });

    const errors = (result.details?.errors as string[] | undefined) ?? [];
    expect(errors.some((e) => e.includes('refusing to restore through a symlink') && e.includes(sessionsPath))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(outsideDir, 'g1'))).toBe(false);
    expect(fs.lstatSync(sessionsPath).isSymbolicLink()).toBe(true);
  });

  it('rejects a manifest that mislabels a session-db entry with the central DB relPath', () => {
    const stageRoot = tmpDir('nanoclaw-restore-category-mismatch-stage-');
    fs.mkdirSync(path.join(stageRoot, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(stageRoot, 'sessions', 'evil.db'), 'attacker-controlled content, not a sqlite db');
    const manifest = {
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      entries: [
        {
          category: 'session-db',
          arcPath: 'sessions/evil.db',
          relPath: 'v2.db',
          sizeBytes: 10,
        },
      ],
      skippedSecrets: [],
    };
    fs.writeFileSync(path.join(stageRoot, 'manifest.json'), JSON.stringify(manifest));
    const archivePath = path.join(tmpDir('nanoclaw-restore-category-mismatch-archive-'), 'category-mismatch.tar.gz');
    execFileSync('tar', ['-czf', archivePath, '-C', stageRoot, '.'], { stdio: ['ignore', 'ignore', 'pipe'] });

    const targetRoot = tmpDir('nanoclaw-restore-category-mismatch-target-');
    const targetRoots = fixtureRoots(targetRoot);
    const result = runRestore({ cwd: targetRoot }, archivePath, {
      yes: true,
      dataDir: targetRoots.dataDir,
      configDir: targetRoots.configDir,
    });

    expect(result.severity).toBe('block');
    expect(result.reason).toMatch(/not a recognized session DB path/);
    expect(fs.existsSync(path.join(targetRoots.dataDir, 'v2.db'))).toBe(false);
  });
});

describe('checkCentralDbHealth', () => {
  it('is silent when the central DB does not exist', () => {
    const root = tmpDir('nanoclaw-doctor-central-missing-');
    expect(checkCentralDbHealth(path.join(root, 'data'))).toEqual([]);
  });

  it('flags a 0-byte central DB', () => {
    const root = tmpDir('nanoclaw-doctor-central-empty-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'v2.db'), '');
    const warnings = checkCentralDbHealth(dataDir);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/0-byte/);
  });

  it('flags a central DB missing the expected schema', () => {
    const root = tmpDir('nanoclaw-doctor-central-wrong-schema-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new Database(path.join(dataDir, 'v2.db'));
    db.exec('CREATE TABLE unrelated (id TEXT);');
    db.close();
    const warnings = checkCentralDbHealth(dataDir);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/missing the expected schema/);
  });

  it('is silent for a healthy central DB', () => {
    const root = tmpDir('nanoclaw-doctor-central-healthy-');
    const dataDir = path.join(root, 'data');
    makeCentralDb(path.join(dataDir, 'v2.db'));
    expect(checkCentralDbHealth(dataDir)).toEqual([]);
  });
});

describe('checkConfigFileHealth', () => {
  it('is silent when the allowlist files are absent (documented safe default)', () => {
    const root = tmpDir('nanoclaw-doctor-config-missing-');
    expect(checkConfigFileHealth(path.join(root, 'config'))).toEqual([]);
  });

  it('flags malformed JSON', () => {
    const root = tmpDir('nanoclaw-doctor-config-malformed-');
    const configDir = path.join(root, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'mount-allowlist.json'), '{ not valid json');
    const warnings = checkConfigFileHealth(configDir);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/not valid JSON/);
  });

  it('flags a mount-allowlist.json missing allowedRoots', () => {
    const root = tmpDir('nanoclaw-doctor-config-missing-field-');
    const configDir = path.join(root, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'mount-allowlist.json'), JSON.stringify({ blockedPatterns: [] }));
    const warnings = checkConfigFileHealth(configDir);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/allowedRoots/);
  });
});

describe('checkEnvFileHealth', () => {
  it('is silent when .env does not exist', () => {
    const root = tmpDir('nanoclaw-doctor-env-missing-');
    expect(checkEnvFileHealth(root)).toEqual([]);
  });

  it('flags duplicate keys by name only, never the value', () => {
    const root = tmpDir('nanoclaw-doctor-env-dup-');
    fs.writeFileSync(
      path.join(root, '.env'),
      ['TELEGRAM_BOT_TOKEN=first-secret-abc', '# comment', 'TELEGRAM_BOT_TOKEN=second-secret-xyz'].join('\n'),
    );
    const warnings = checkEnvFileHealth(root);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('TELEGRAM_BOT_TOKEN');
    expect(warnings[0]).not.toContain('first-secret-abc');
    expect(warnings[0]).not.toContain('second-secret-xyz');
  });

  it('is silent for a well-formed .env with no duplicates', () => {
    const root = tmpDir('nanoclaw-doctor-env-clean-');
    fs.writeFileSync(path.join(root, '.env'), 'TELEGRAM_BOT_TOKEN=abc\nOTHER_KEY=def\n');
    expect(checkEnvFileHealth(root)).toEqual([]);
  });
});

describe('feature databases', () => {
  function makeChronicleDb(dataDir: string, marker: string): string {
    const dbPath = path.join(dataDir, 'chronicle', 'chronicle.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.pragma('journal_mode = DELETE');
    db.exec(`CREATE TABLE IF NOT EXISTS fragments (id INTEGER PRIMARY KEY, body TEXT)`);
    const insert = db.prepare(`INSERT INTO fragments (body) VALUES (?)`);
    for (let i = 0; i < 200; i++) insert.run(`${marker} fragment ${i}`);
    db.close();
    return dbPath;
  }

  function openFeedWriter(dataDir: string, marker: string): Database.Database {
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new Database(path.join(dataDir, 'feed.db'));
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS feed_items (id TEXT PRIMARY KEY, title TEXT)`);
    db.prepare(`INSERT INTO feed_items VALUES (?, ?)`).run(`${marker}-checkpointed`, 'old');
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.pragma('wal_autocheckpoint = 0');
    db.prepare(`INSERT INTO feed_items VALUES (?, ?)`).run(`${marker}-only-in-wal`, 'new');
    return db;
  }

  function rows(dbPath: string, sql: string): unknown[] {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  }

  const CHRONICLE_ROWS = 'SELECT id, body FROM fragments ORDER BY id';
  const FEED_ROWS = 'SELECT id, title FROM feed_items ORDER BY id';

  function markInstalled(dataDir: string): void {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'install-id'), '00000000-0000-4000-8000-00000000f714\n');
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('archives both databases from the state root and records a missing one as absent', () => {
    const root = tmpDir('nanoclaw-backup-features-');
    try {
      const roots = fixtureRoots(root);
      makeCentralDb(path.join(roots.dataDir, 'v2.db'));
      makeChronicleDb(roots.dataDir, 'source');

      const withoutFeed = runBackup({ cwd: root }, roots);
      expect(withoutFeed.severity).toBe('pass');
      expect(withoutFeed.details?.featureDatabases).toEqual([
        { name: 'chronicle', relPath: 'chronicle/chronicle.db', state: 'included' },
        { name: 'feed', relPath: 'feed.db', state: 'absent' },
        { name: 'wiki', relPath: 'wiki/wiki.db', state: 'absent' },
      ]);

      const feed = openFeedWriter(roots.dataDir, 'source');
      try {
        const both = runBackup({ cwd: root }, roots);
        expect(both.severity).toBe('pass');
        const archive = both.details?.archivePath as string;
        const listing = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
        expect(listing).toContain('features/chronicle/chronicle.db');
        expect(listing).toContain('features/feed.db');
        expect(listing).not.toContain('feed.db-wal');
        expect(listing).not.toContain('.page-snapshot-');
        const extracted = tmpDir('nanoclaw-backup-features-extract-');
        try {
          execFileSync('tar', ['-xzf', archive, '-C', extracted]);
          const manifest = JSON.parse(fs.readFileSync(path.join(extracted, 'manifest.json'), 'utf8'));
          expect(manifest.featureDatabases.map((db: { state: string }) => db.state)).toEqual([
            'included',
            'included',
            'absent',
          ]);
          const feedCopy = path.join(extracted, 'features', 'feed.db');
          expect(rows(feedCopy, FEED_ROWS)).toEqual([
            { id: 'source-checkpointed', title: 'old' },
            { id: 'source-only-in-wal', title: 'new' },
          ]);
          expect(fs.readFileSync(feedCopy).subarray(18, 20)).toEqual(Buffer.from([1, 1]));
        } finally {
          fs.rmSync(extracted, { recursive: true, force: true });
        }
      } finally {
        feed.close();
      }
      const leftovers = fs.readdirSync(path.join(roots.dataDir, 'backups')).filter((name) => name.startsWith('.'));
      expect(leftovers).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('round-trips both databases through backup and an explicit restore', () => {
    const sourceRoot = tmpDir('nanoclaw-features-roundtrip-src-');
    const targetRoot = tmpDir('nanoclaw-features-roundtrip-dst-');
    try {
      const source = fixtureRoots(sourceRoot);
      makeCentralDb(path.join(source.dataDir, 'v2.db'));
      const sourceChronicle = makeChronicleDb(source.dataDir, 'source');
      const feed = openFeedWriter(source.dataDir, 'source');
      let archive: string;
      try {
        const backup = runBackup({ cwd: sourceRoot }, source);
        expect(backup.severity).toBe('pass');
        archive = backup.details?.archivePath as string;
      } finally {
        feed.close();
      }

      const target = fixtureRoots(targetRoot);
      markInstalled(target.dataDir);
      makeCentralDb(path.join(target.dataDir, 'v2.db'));
      const targetChronicle = makeChronicleDb(target.dataDir, 'target');
      openFeedWriter(target.dataDir, 'target').close();
      const oldChronicleRows = rows(targetChronicle, CHRONICLE_ROWS);

      const restored = runRestore({ cwd: targetRoot }, archive, {
        yes: true,
        ...target,
        includeDatabases: ['chronicle', 'feed'],
      });
      expect(restored.severity).toBe('pass');
      expect(restored.details?.restored).toEqual(
        expect.arrayContaining(['features/chronicle/chronicle.db', 'features/feed.db']),
      );
      expect(restored.details?.nextAction).toMatch(/stop\.sh/);
      expect(rows(targetChronicle, CHRONICLE_ROWS)).toEqual(rows(sourceChronicle, CHRONICLE_ROWS));
      expect(rows(path.join(target.dataDir, 'feed.db'), FEED_ROWS)).toEqual([
        { id: 'source-checkpointed', title: 'old' },
        { id: 'source-only-in-wal', title: 'new' },
      ]);

      const snapshot = restored.details?.preRestoreSnapshot as string;
      const extracted = tmpDir('nanoclaw-features-roundtrip-pre-');
      try {
        execFileSync('tar', ['-xzf', snapshot, '-C', extracted]);
        expect(rows(path.join(extracted, 'features', 'chronicle', 'chronicle.db'), CHRONICLE_ROWS)).toEqual(
          oldChronicleRows,
        );
        expect(rows(path.join(extracted, 'features', 'feed.db'), FEED_ROWS)).toEqual([
          { id: 'target-checkpointed', title: 'old' },
          { id: 'target-only-in-wal', title: 'new' },
        ]);
      } finally {
        fs.rmSync(extracted, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(sourceRoot, { recursive: true, force: true });
      fs.rmSync(targetRoot, { recursive: true, force: true });
    }
  });

  it('leaves the live databases untouched unless they are named', () => {
    const sourceRoot = tmpDir('nanoclaw-features-default-src-');
    const targetRoot = tmpDir('nanoclaw-features-default-dst-');
    try {
      const source = fixtureRoots(sourceRoot);
      makeCentralDb(path.join(source.dataDir, 'v2.db'));
      makeChronicleDb(source.dataDir, 'source');
      openFeedWriter(source.dataDir, 'source').close();
      const archive = runBackup({ cwd: sourceRoot }, source).details?.archivePath as string;

      const target = fixtureRoots(targetRoot);
      markInstalled(target.dataDir);
      makeCentralDb(path.join(target.dataDir, 'v2.db'));
      const targetChronicle = makeChronicleDb(target.dataDir, 'target');
      const chronicleBytes = fs.readFileSync(targetChronicle);

      const dryRun = runRestore({ cwd: targetRoot }, archive, target);
      expect(dryRun.severity).toBe('pass');
      expect((dryRun.details?.entries as Array<{ relPath: string }>).map((e) => e.relPath)).toEqual(['v2.db']);
      expect((dryRun.details?.skipped as Array<{ relPath: string; reason: string }>).map((e) => e.reason)).toEqual([
        'restored only with --include chronicle',
        'restored only with --include feed',
      ]);

      const applied = runRestore({ cwd: targetRoot }, archive, { yes: true, ...target });
      expect(applied.severity).toBe('pass');
      expect(applied.details?.restored).toEqual(['central/v2.db']);
      expect(fs.readFileSync(targetChronicle)).toEqual(chronicleBytes);
      expect(fs.existsSync(path.join(target.dataDir, 'feed.db'))).toBe(false);

      const listing = execFileSync('tar', ['-tzf', applied.details?.preRestoreSnapshot as string], {
        encoding: 'utf8',
      });
      expect(listing).not.toContain('features/');

      const onlyFeed = runRestore({ cwd: targetRoot }, archive, { yes: true, ...target, includeDatabases: ['feed'] });
      expect(onlyFeed.severity).toBe('pass');
      expect(onlyFeed.details?.restored).toEqual(['central/v2.db', 'features/feed.db']);
      expect(fs.readFileSync(targetChronicle)).toEqual(chronicleBytes);
    } finally {
      fs.rmSync(sourceRoot, { recursive: true, force: true });
      fs.rmSync(targetRoot, { recursive: true, force: true });
    }
  });

  it('refuses an unknown or missing named database without changing anything', () => {
    const sourceRoot = tmpDir('nanoclaw-features-missing-src-');
    const targetRoot = tmpDir('nanoclaw-features-missing-dst-');
    try {
      const source = fixtureRoots(sourceRoot);
      makeCentralDb(path.join(source.dataDir, 'v2.db'));
      const archive = runBackup({ cwd: sourceRoot }, source).details?.archivePath as string;
      const target = fixtureRoots(targetRoot);

      const unknown = runRestore({ cwd: targetRoot }, archive, { yes: true, ...target, includeDatabases: ['v2'] });
      expect(unknown.severity).toBe('block');
      expect(unknown.reason).toMatch(/Unknown database/);

      const missing = runRestore({ cwd: targetRoot }, archive, {
        yes: true,
        ...target,
        includeDatabases: ['chronicle'],
      });
      expect(missing.severity).toBe('block');
      expect(missing.reason).toMatch(/does not contain the requested database/);
      expect(fs.existsSync(path.join(target.dataDir, 'v2.db'))).toBe(false);
    } finally {
      fs.rmSync(sourceRoot, { recursive: true, force: true });
      fs.rmSync(targetRoot, { recursive: true, force: true });
    }
  });

  function bytesUnder(dir: string): number {
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
      if (entry.isFile()) total += fs.statSync(path.join(entry.parentPath, entry.name)).size;
    }
    return total;
  }

  it('counts what is already staged before snapshotting the next database', () => {
    const root = tmpDir('nanoclaw-backup-space-');
    try {
      const roots = fixtureRoots(root);
      const chronicle = makeChronicleDb(roots.dataDir, 'source');
      openFeedWriter(roots.dataDir, 'source').close();
      const chronicleSize = fs.statSync(chronicle).size;
      const feedSize = fs.statSync(path.join(roots.dataDir, 'feed.db')).size;
      const reserve = 2 * 1024 * 1024 * 1024;
      const free = reserve + 2 * chronicleSize + 2 * feedSize - Math.floor(chronicleSize / 2);
      const realStatfs = fs.statfsSync;
      vi.spyOn(fs, 'statfsSync').mockImplementation(((dir: fs.PathLike) => {
        const real = realStatfs(dir);
        return { ...real, bsize: 1, bavail: free - bytesUnder(String(dir)) };
      }) as typeof fs.statfsSync);

      const result = runBackup({ cwd: root }, roots);

      expect(result.severity).toBe('warning');
      expect(result.details?.featureDatabases).toEqual([
        { name: 'chronicle', relPath: 'chronicle/chronicle.db', state: 'included' },
        { name: 'feed', relPath: 'feed.db', state: 'failed' },
        { name: 'wiki', relPath: 'wiki/wiki.db', state: 'absent' },
      ]);
      expect((result.details?.copyErrors as string[]).join('\n')).toMatch(/feed DB .* free beside the backups/);
      const listing = execFileSync('tar', ['-tzf', result.details?.archivePath as string], { encoding: 'utf8' });
      expect(listing).toContain('features/chronicle/chronicle.db');
      expect(listing).not.toContain('features/feed.db');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  describe('restoring a named database', () => {
    interface Fixture {
      sourceRoot: string;
      targetRoot: string;
      target: BackupRoots;
      archive: string;
      targetFeed: string;
      targetChronicle: string;
    }
    const fixtures: string[] = [];
    afterEach(() => {
      for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    });

    function fixture(options: { corruptArchivedFeed?: boolean } = {}): Fixture {
      const sourceRoot = tmpDir('nanoclaw-named-restore-src-');
      const targetRoot = tmpDir('nanoclaw-named-restore-dst-');
      fixtures.push(sourceRoot, targetRoot);
      const source = fixtureRoots(sourceRoot);
      makeCentralDb(path.join(source.dataDir, 'v2.db'));
      makeChronicleDb(source.dataDir, 'source');
      openFeedWriter(source.dataDir, 'source').close();
      let archive = runBackup({ cwd: sourceRoot }, source).details?.archivePath as string;
      if (options.corruptArchivedFeed) {
        const unpacked = tmpDir('nanoclaw-named-restore-repack-');
        fixtures.push(unpacked);
        execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
        const feedCopy = path.join(unpacked, 'features', 'feed.db');
        const bytes = fs.readFileSync(feedCopy);
        const pageSize = bytes.readUInt16BE(16);
        bytes.fill(0xff, pageSize, pageSize * 2);
        fs.writeFileSync(feedCopy, bytes);
        archive = path.join(sourceRoot, 'damaged.tar.gz');
        execFileSync('tar', ['-czf', archive, '-C', unpacked, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
      }

      const target = fixtureRoots(targetRoot);
      markInstalled(target.dataDir);
      makeCentralDb(path.join(target.dataDir, 'v2.db'));
      const targetChronicle = makeChronicleDb(target.dataDir, 'target');
      openFeedWriter(target.dataDir, 'target').close();
      return {
        sourceRoot,
        targetRoot,
        target,
        archive,
        targetFeed: path.join(target.dataDir, 'feed.db'),
        targetChronicle,
      };
    }

    function leftoversBeside(file: string): string[] {
      return fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.restoring-'));
    }

    it('refuses while the Host is running and changes nothing', async () => {
      const f = fixture();
      const feedBytes = fs.readFileSync(f.targetFeed);
      const centralBytes = fs.readFileSync(path.join(f.target.dataDir, 'v2.db'));
      const host = spawn('sleep', ['30'], { stdio: 'ignore' });
      const hostLease = acquireHostMaintenanceLease(f.targetRoot, { ownerPid: host.pid });
      try {
        const result = runRestore({ cwd: f.targetRoot }, f.archive, {
          yes: true,
          ...f.target,
          includeDatabases: ['feed'],
        });

        expect(result.severity).toBe('block');
        expect(result.reason).toMatch(/Host .*running/);
        expect(result.nextAction).toMatch(/stop\.sh/);
        expect(fs.readFileSync(f.targetFeed)).toEqual(feedBytes);
        expect(fs.readFileSync(path.join(f.target.dataDir, 'v2.db'))).toEqual(centralBytes);
        const snapshots = fs
          .readdirSync(path.join(f.target.dataDir, 'backups'))
          .filter((n) => n.includes('pre-restore'));
        expect(snapshots).toEqual([]);

        const ordinary = runRestore({ cwd: f.targetRoot }, f.archive, { yes: true, ...f.target });
        expect(ordinary.severity).toBe('pass');
        expect(fs.readFileSync(f.targetFeed)).toEqual(feedBytes);
      } finally {
        hostLease.release();
        host.kill();
        await new Promise((resolve) => host.once('exit', resolve));
      }

      const after = runRestore({ cwd: f.targetRoot }, f.archive, {
        yes: true,
        ...f.target,
        includeDatabases: ['feed'],
      });
      expect(after.severity).toBe('pass');
      expect(rows(f.targetFeed, FEED_ROWS)).toEqual([
        { id: 'source-checkpointed', title: 'old' },
        { id: 'source-only-in-wal', title: 'new' },
      ]);
    }, 30_000);

    it('refuses when it cannot establish whether a Host is running', () => {
      const f = fixture();
      fs.rmSync(path.join(f.target.dataDir, 'install-id'));
      const feedBytes = fs.readFileSync(f.targetFeed);

      const result = runRestore({ cwd: f.targetRoot }, f.archive, {
        yes: true,
        ...f.target,
        includeDatabases: ['feed'],
      });

      expect(result.severity).toBe('block');
      expect(result.reason).toMatch(/install id is missing/);
      expect(fs.readFileSync(f.targetFeed)).toEqual(feedBytes);
    });

    it('keeps the live database when the archived copy fails the integrity check', () => {
      const f = fixture({ corruptArchivedFeed: true });
      const feedBytes = fs.readFileSync(f.targetFeed);

      const result = runRestore({ cwd: f.targetRoot }, f.archive, {
        yes: true,
        ...f.target,
        includeDatabases: ['feed'],
      });

      expect(result.severity).toBe('warning');
      expect((result.details?.errors as string[]).join('\n')).toMatch(
        /features\/feed\.db: .*(integrity_check|malformed)/,
      );
      expect(result.details?.restored).toEqual(['central/v2.db']);
      expect(fs.readFileSync(f.targetFeed)).toEqual(feedBytes);
      expect(leftoversBeside(f.targetFeed)).toEqual([]);
    });

    it('keeps the live database when writing the temporary copy fails', () => {
      const f = fixture();
      const chronicleBytes = fs.readFileSync(f.targetChronicle);
      const realCopy = fs.copyFileSync;
      vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
        if (String(to).includes('.restoring-')) {
          fs.writeFileSync(to as string, 'partial');
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        realCopy(from, to, mode);
      });

      const result = runRestore({ cwd: f.targetRoot }, f.archive, {
        yes: true,
        ...f.target,
        includeDatabases: ['chronicle'],
      });

      expect(result.severity).toBe('warning');
      expect((result.details?.errors as string[]).join('\n')).toMatch(/features\/chronicle\/chronicle\.db: .*ENOSPC/);
      expect(fs.readFileSync(f.targetChronicle)).toEqual(chronicleBytes);
      expect(leftoversBeside(f.targetChronicle)).toEqual([]);
    });

    it('finishes cleanly after a replacement that was interrupted before the rename', () => {
      const f = fixture();
      const oldRows = rows(f.targetFeed, FEED_ROWS);
      const temp = `${f.targetFeed}.restoring-0f1e2d3c`;
      fs.writeFileSync(temp, 'half-written');
      fs.writeFileSync(`${temp}.old-journal`, Buffer.alloc(0));

      const dryRun = runRestore({ cwd: f.targetRoot }, f.archive, { ...f.target, includeDatabases: ['feed'] });
      expect(dryRun.severity).toBe('pass');
      expect(leftoversBeside(f.targetFeed)).toHaveLength(2);

      const result = runRestore({ cwd: f.targetRoot }, f.archive, {
        yes: true,
        ...f.target,
        includeDatabases: ['feed'],
      });

      expect(result.severity).toBe('pass');
      expect(leftoversBeside(f.targetFeed)).toEqual([]);
      expect(rows(f.targetFeed, FEED_ROWS)).toEqual([
        { id: 'source-checkpointed', title: 'old' },
        { id: 'source-only-in-wal', title: 'new' },
      ]);
      const extracted = tmpDir('nanoclaw-named-restore-pre-');
      fixtures.push(extracted);
      execFileSync('tar', ['-xzf', result.details?.preRestoreSnapshot as string, '-C', extracted]);
      expect(rows(path.join(extracted, 'features', 'feed.db'), FEED_ROWS)).toEqual(oldRows);
    });

    it('does not let a log left by the replaced database reach the restored one', () => {
      const f = fixture();
      const writer = openFeedWriter(path.join(f.targetRoot, 'scratch'), 'target');
      writer.prepare(`INSERT INTO feed_items VALUES (?, ?)`).run('stale-row', 'from the replaced database');
      fs.copyFileSync(path.join(f.targetRoot, 'scratch', 'feed.db'), f.targetFeed);
      fs.copyFileSync(path.join(f.targetRoot, 'scratch', 'feed.db-wal'), `${f.targetFeed}-wal`);
      writer.close();
      fs.writeFileSync(`${f.targetFeed}-journal`, Buffer.alloc(0));

      const result = runRestore({ cwd: f.targetRoot }, f.archive, {
        yes: true,
        ...f.target,
        includeDatabases: ['feed'],
      });

      expect(result.severity).toBe('pass');
      for (const suffix of ['-wal', '-shm', '-journal']) expect(fs.existsSync(`${f.targetFeed}${suffix}`)).toBe(false);
      expect(rows(f.targetFeed, FEED_ROWS)).toEqual([
        { id: 'source-checkpointed', title: 'old' },
        { id: 'source-only-in-wal', title: 'new' },
      ]);
      const extracted = tmpDir('nanoclaw-named-restore-stale-');
      fixtures.push(extracted);
      execFileSync('tar', ['-xzf', result.details?.preRestoreSnapshot as string, '-C', extracted]);
      expect(rows(path.join(extracted, 'features', 'feed.db'), FEED_ROWS)).toContainEqual({
        id: 'stale-row',
        title: 'from the replaced database',
      });
    });
  });

  it('accepts only the known feature database paths', () => {
    const roots: BackupRoots = { dataDir: '/tmp/nanoclaw-test/data', configDir: '/tmp/nanoclaw-test/config' };
    expect(resolveRestoreDestination('feature-db', 'chronicle/chronicle.db', roots)).toBe(
      path.join(roots.dataDir, 'chronicle', 'chronicle.db'),
    );
    expect(resolveRestoreDestination('feature-db', 'feed.db', roots)).toBe(path.join(roots.dataDir, 'feed.db'));
    expect(() => resolveRestoreDestination('feature-db', 'v2.db', roots)).toThrow(/not a recognized feature DB/);
    expect(() => resolveRestoreDestination('feature-db', 'chronicle/other.db', roots)).toThrow(
      /not a recognized feature DB/,
    );
    expect(() => resolveRestoreDestination('central-db', 'feed.db', roots)).toThrow(/expected central DB filename/);
    expect(validateArchiveEntryNames(['./features/chronicle/chronicle.db', './features/feed.db'])).toEqual({
      ok: true,
    });
  });
});
