#!/usr/bin/env tsx
/**
 * Copy the X login from the Mac's Microsoft Edge to the server's headless
 * browser.
 *
 * Edge keeps cookies in a SQLite file, each value encrypted with AES-128-CBC
 * under a key derived from the "Microsoft Edge Safe Storage" keychain item.
 * Copying the profile itself would not work on Linux: nothing there can derive
 * that key. So this script decrypts only the x.com and twitter.com cookies,
 * writes them as a Playwright storage-state JSON, and streams that JSON over
 * SSH into a 0600 file owned by the runtime user. The JSON never touches the
 * Mac's disk and no cookie value is printed.
 *
 * macOS asks once whether this process may read the keychain item.
 * Logging out of X in Edge also invalidates the copy on the server.
 *
 * Usage:
 *   pnpm exec tsx scripts/x-auth-sync.ts --dry-run      # decrypt and check only, upload nothing
 *   pnpm exec tsx scripts/x-auth-sync.ts --profile "Profile 1" --remote my-server \
 *     --remote-user assistant --remote-path /srv/assistant/state/x-auth/storage-state.json
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import Database from 'better-sqlite3';

export interface SyncOptions {
  profile: string;
  remote: string;
  remoteUser: string;
  remotePath: string;
  dryRun: boolean;
}

export interface EdgeCookieRow {
  host_key: string;
  name: string;
  path: string;
  encrypted_value: Buffer;
  expires_utc: number | bigint;
  is_secure: number;
  is_httponly: number;
  samesite: number;
}

export interface StorageCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
}

const DEFAULTS: SyncOptions = {
  profile: 'Default',
  remote: '',
  remoteUser: '',
  remotePath: '',
  dryRun: false,
};

// The remote side receives one command line through the login shell, so these
// are restricted to characters that need no quoting rather than quoted.
const REMOTE_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;
const REMOTE_USER_PATTERN = /^[a-z_][a-z0-9_-]*$/;
const REMOTE_PATH_PATTERN = /^\/[A-Za-z0-9._/-]+\.json$/;

const REQUIRED_COOKIES = ['auth_token', 'ct0'];
// Chromium's cookie times count microseconds from 1601-01-01.
const WINDOWS_TO_UNIX_EPOCH_SECONDS = 11_644_473_600;
// From cookie DB version 24 on, the plaintext starts with SHA-256(host_key).
const HOST_DIGEST_DB_VERSION = 24;

export function parseArgs(argv: string[]): SyncOptions {
  const options = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--profile') options.profile = value();
    else if (arg === '--remote') options.remote = value();
    else if (arg === '--remote-user') options.remoteUser = value();
    else if (arg === '--remote-path') options.remotePath = value();
    else if (arg === '--dry-run') options.dryRun = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  validateRemoteOptions(options, !options.dryRun);
  return options;
}

function validateRemoteOptions(options: SyncOptions, required: boolean): void {
  if (options.remote && !REMOTE_HOST_PATTERN.test(options.remote)) throw new Error(`unsafe --remote ${options.remote}`);
  if (options.remoteUser && !REMOTE_USER_PATTERN.test(options.remoteUser)) {
    throw new Error(`unsafe --remote-user ${options.remoteUser}`);
  }
  if (options.remotePath && (!REMOTE_PATH_PATTERN.test(options.remotePath) || options.remotePath.includes('..'))) {
    throw new Error(`unsafe --remote-path ${options.remotePath}`);
  }
  if (required && (!options.remote || !options.remoteUser || !options.remotePath)) {
    throw new Error('upload requires explicit --remote, --remote-user and --remote-path');
  }
}

export function deriveKey(safeStoragePassword: string): Buffer {
  return crypto.pbkdf2Sync(safeStoragePassword, 'saltysalt', 1003, 16, 'sha1');
}

export function decryptCookieValue(row: EdgeCookieRow, key: Buffer, dbVersion: number): string {
  const prefix = row.encrypted_value.subarray(0, 3).toString('latin1');
  if (prefix !== 'v10') throw new Error(`cookie ${row.name} uses unsupported encryption ${JSON.stringify(prefix)}`);
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  let plain = Buffer.concat([decipher.update(row.encrypted_value.subarray(3)), decipher.final()]);
  if (dbVersion >= HOST_DIGEST_DB_VERSION) {
    const digest = crypto.createHash('sha256').update(row.host_key).digest();
    if (!plain.subarray(0, 32).equals(digest)) throw new Error(`cookie ${row.name} failed its host check`);
    plain = plain.subarray(32);
  }
  return plain.toString('utf8');
}

export function toStorageCookie(row: EdgeCookieRow, value: string): StorageCookie {
  const expiresUtc = Number(row.expires_utc);
  return {
    name: row.name,
    value,
    domain: row.host_key,
    path: row.path,
    expires: expiresUtc > 0 ? Math.floor(expiresUtc / 1_000_000 - WINDOWS_TO_UNIX_EPOCH_SECONDS) : -1,
    httpOnly: row.is_httponly === 1,
    secure: row.is_secure === 1,
    // Chromium: -1 unspecified (treated as Lax), 0 no restriction, 1 lax, 2 strict.
    sameSite: row.samesite === 0 ? 'None' : row.samesite === 2 ? 'Strict' : 'Lax',
  };
}

export function buildStorageState(rows: EdgeCookieRow[], key: Buffer, dbVersion: number) {
  const nowSeconds = Date.now() / 1000;
  const cookies = rows
    .map((row) => toStorageCookie(row, decryptCookieValue(row, key, dbVersion)))
    .filter((cookie) => cookie.expires === -1 || cookie.expires > nowSeconds);
  const missing = REQUIRED_COOKIES.filter(
    (name) => !cookies.some((cookie) => cookie.name === name && cookie.value !== ''),
  );
  if (missing.length > 0) {
    throw new Error(`Edge has no current X login (missing ${missing.join(', ')}); sign in to x.com in Edge first`);
  }
  return { cookies, origins: [] };
}

function readEdgeCookies(profile: string): { rows: EdgeCookieRow[]; dbVersion: number } {
  const source = path.join(os.homedir(), 'Library/Application Support/Microsoft Edge', profile, 'Cookies');
  if (!fs.existsSync(source)) throw new Error(`no Edge cookie database at ${source}`);
  // Edge holds the live file open; read a private copy (with its WAL) instead.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-auth-sync-'));
  try {
    for (const suffix of ['', '-wal']) {
      if (fs.existsSync(source + suffix)) fs.copyFileSync(source + suffix, path.join(dir, `Cookies${suffix}`));
    }
    const db = new Database(path.join(dir, 'Cookies'), { readonly: true });
    try {
      const version = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value: string } | undefined;
      const rows = db
        .prepare(
          `SELECT host_key, name, path, encrypted_value, expires_utc, is_secure, is_httponly, samesite
             FROM cookies
            WHERE host_key IN ('x.com', '.x.com', 'twitter.com', '.twitter.com')`,
        )
        .all() as EdgeCookieRow[];
      return { rows, dbVersion: Number(version?.value ?? 0) };
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readSafeStoragePassword(): string {
  return execFileSync('security', ['find-generic-password', '-w', '-s', 'Microsoft Edge Safe Storage'], {
    encoding: 'utf8',
  }).trim();
}

export function buildUploadArgs(options: SyncOptions): string[] {
  validateRemoteOptions(options, true);
  const dir = path.posix.dirname(options.remotePath);
  const temporary = `${options.remotePath}.upload`;
  const script = `umask 077 && mkdir -p ${dir} && cat > ${temporary} && mv ${temporary} ${options.remotePath} && stat -c '%U %a %s' ${options.remotePath}`;
  return [options.remote, 'sudo', '-u', options.remoteUser, 'sh', '-c', `"${script}"`];
}

function main(argv: string[]): void {
  if (process.platform !== 'darwin') throw new Error('x-auth-sync reads the Mac Edge profile and runs only on macOS');
  const options = parseArgs(argv);
  const { rows, dbVersion } = readEdgeCookies(options.profile);
  const state = buildStorageState(rows, deriveKey(readSafeStoragePassword()), dbVersion);
  const names = state.cookies.map((cookie) => cookie.name).sort();
  console.log(`Decrypted ${names.length} X cookies from Edge profile ${options.profile}: ${names.join(', ')}`);
  if (options.dryRun) {
    console.log('Dry run: nothing uploaded.');
    return;
  }
  const receipt = execFileSync('ssh', buildUploadArgs(options), {
    input: JSON.stringify(state),
    encoding: 'utf8',
  }).trim();
  console.log(`Wrote ${options.remote}:${options.remotePath} (owner, mode, bytes: ${receipt})`);
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith('x-auth-sync.ts')) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
