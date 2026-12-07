import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export type WhatsAppAuthMethod = 'qr' | 'pairing-code';

export function parseWhatsAppAuthArgs(args: string[]): {
  method: WhatsAppAuthMethod;
  phone?: string;
} {
  let method: WhatsAppAuthMethod = 'qr';
  let phone: string | undefined;
  let methodSeen = false;
  let phoneSeen = false;

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--method': {
        if (methodSeen) throw new Error('--method may be specified only once');
        methodSeen = true;
        const raw = args[++i];
        if (raw === 'qr' || raw === 'pairing-code') {
          method = raw;
        } else {
          throw new Error(`Unknown --method: ${raw} (expected 'qr' or 'pairing-code')`);
        }
        break;
      }
      case '--phone': {
        if (phoneSeen) throw new Error('--phone may be specified only once');
        phoneSeen = true;
        const raw = args[++i];
        if (!raw || raw.startsWith('--')) throw new Error('Missing --phone value');
        phone = raw;
        break;
      }
      default:
        throw new Error(`Unknown WhatsApp authentication argument: ${args[i]}`);
    }
  }

  if (method === 'pairing-code' && !phone) {
    throw new Error('--phone is required for pairing-code method');
  }
  if (method === 'pairing-code' && !/^\d{8,15}$/.test(phone!)) {
    throw new Error('Pairing phone must contain 8 to 15 digits with country code');
  }
  if (method === 'qr' && phone !== undefined) {
    throw new Error('--phone is only valid with pairing-code method');
  }

  return { method, phone };
}

export interface PersistedWhatsAppCredentials {
  registered: true;
  me: { id: string };
}

export interface WhatsAppStateWriteAuthority {
  assertOwned(): void;
}

const PINNED_DIRECTORY_ATOMIC_WRITE = String.raw`
const crypto = require('node:crypto');
const fs = require('node:fs');
const [target, temporary, displaced, expectedDirectory, expectedTarget] = process.argv.slice(1);
const fail = (message) => { throw new Error(message); };
const singleton = (stat, label) => {
  if (!stat.isFile() || stat.nlink !== 1) fail(label + ' is not an ordinary singleton file');
};
const fingerprint = (name) => {
  let fd;
  try {
    fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { existed: false };
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    singleton(stat, name);
    const contents = fs.readFileSync(fd);
    return {
      existed: true,
      device: stat.dev,
      inode: stat.ino,
      mode: stat.mode & 0o777,
      sha256: crypto.createHash('sha256').update(contents).digest('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
};
const cwd = fs.statSync('.');
const directory = JSON.parse(expectedDirectory);
if (!cwd.isDirectory() || cwd.dev !== directory.device || cwd.ino !== directory.inode) {
  fail('Pinned directory identity changed before private write');
}
if (JSON.stringify(fingerprint(target)) !== expectedTarget) {
  fail('Private target changed before atomic replacement');
}
const contents = fs.readFileSync(0);
const expected = JSON.parse(expectedTarget);
let temporaryExists = false;
let displacedTarget = false;
const restoreDisplaced = () => {
  if (!displacedTarget) return;
  try {
    fs.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      fs.renameSync(displaced, target);
      displacedTarget = false;
      return;
    }
    throw error;
  }
};
try {
  const fd = fs.openSync(
    temporary,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  temporaryExists = true;
  try {
    singleton(fs.fstatSync(fd), temporary);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (JSON.stringify(fingerprint(target)) !== expectedTarget) {
    fail('Private target changed before atomic replacement');
  }
  if (expected.existed) {
    fs.renameSync(target, displaced);
    displacedTarget = true;
    if (JSON.stringify(fingerprint(displaced)) !== expectedTarget) {
      restoreDisplaced();
      fail('Private target changed during atomic replacement');
    }
  }
  fs.linkSync(temporary, target);
  fs.unlinkSync(temporary);
  temporaryExists = false;
  const written = fingerprint(target);
  if (!written.existed || written.mode !== 0o600 || written.sha256 !== crypto.createHash('sha256').update(contents).digest('hex')) {
    fail('Private target verification failed after atomic replacement');
  }
  if (displacedTarget) {
    fs.unlinkSync(displaced);
    displacedTarget = false;
  }
} finally {
  if (temporaryExists) {
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
  }
  restoreDisplaced();
}
`;

const PINNED_DIRECTORY_ATOMIC_REMOVE = String.raw`
const crypto = require('node:crypto');
const fs = require('node:fs');
const [target, displaced, expectedDirectory, expectedTarget] = process.argv.slice(1);
const fail = (message) => { throw new Error(message); };
const singleton = (stat, label) => {
  if (!stat.isFile() || stat.nlink !== 1) fail(label + ' is not an ordinary singleton file');
};
const fingerprint = (name) => {
  let fd;
  try {
    fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { existed: false };
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    singleton(stat, name);
    return {
      existed: true,
      device: stat.dev,
      inode: stat.ino,
      mode: stat.mode & 0o777,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
};
const cwd = fs.statSync('.');
const directory = JSON.parse(expectedDirectory);
const expected = JSON.parse(expectedTarget);
if (!cwd.isDirectory() || cwd.dev !== directory.device || cwd.ino !== directory.inode) {
  fail('Pinned directory identity changed before private removal');
}
if (JSON.stringify(fingerprint(target)) !== expectedTarget) {
  fail('Private target changed before atomic removal');
}
if (expected.existed) {
  let displacedTarget = false;
  const restoreDisplaced = () => {
    if (!displacedTarget) return;
    try {
      fs.lstatSync(target);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        fs.renameSync(displaced, target);
        displacedTarget = false;
        return;
      }
      throw error;
    }
  };
  try {
    fs.renameSync(target, displaced);
    displacedTarget = true;
    if (JSON.stringify(fingerprint(displaced)) !== expectedTarget) {
      restoreDisplaced();
      fail('Private target changed during atomic removal');
    }
    fs.unlinkSync(displaced);
    displacedTarget = false;
  } finally {
    restoreDisplaced();
  }
  if (fingerprint(target).existed) fail('Private target was recreated during atomic removal');
}
`;

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertSingletonFile(stat: fs.Stats, target: string, label: string): void {
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${label} must be an ordinary file: ${target}`);
  }
  if (stat.nlink !== 1) {
    throw new Error(`${label} must not be hard-linked: ${target}`);
  }
}

function openSingletonFile(target: string, flags: number, label: string): number {
  const fd = fs.openSync(target, flags | fs.constants.O_NOFOLLOW);
  try {
    assertSingletonFile(fs.fstatSync(fd), target, label);
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function privateFileFingerprint(target: string, label: string): Record<string, boolean | number | string> {
  const stat = lstatOrNull(target);
  if (!stat) return { existed: false };
  assertSingletonFile(stat, target, label);
  const fd = openSingletonFile(target, fs.constants.O_RDONLY, label);
  try {
    const opened = fs.fstatSync(fd);
    const contents = fs.readFileSync(fd);
    const finalStat = lstatOrNull(target);
    if (!finalStat || finalStat.dev !== opened.dev || finalStat.ino !== opened.ino) {
      throw new Error(`${label} changed while it was being inspected: ${target}`);
    }
    return {
      existed: true,
      device: opened.dev,
      inode: opened.ino,
      mode: opened.mode & 0o777,
      sha256: createHash('sha256').update(contents).digest('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function chmodDirectoryByDescriptor(target: string, mode: number): void {
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isDirectory()) throw new Error(`Expected an ordinary directory: ${target}`);
    fs.fchmodSync(fd, mode);
  } finally {
    fs.closeSync(fd);
  }
}

function assertInsideOrdinaryRoot(projectRoot: string, target: string): string {
  const root = path.resolve(projectRoot);
  const rootStat = lstatOrNull(root);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`WhatsApp project root must be an ordinary directory: ${root}`);
  }
  const resolved = path.resolve(target);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`WhatsApp private state path escapes the project root: ${target}`);
  }
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean).slice(0, -1)) {
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (!stat) throw new Error(`WhatsApp private state ancestor is missing: ${current}`);
    if (stat.isSymbolicLink()) throw new Error(`WhatsApp private state ancestor is a symlink: ${current}`);
    if (!stat.isDirectory()) throw new Error(`WhatsApp private state ancestor is not a directory: ${current}`);
  }
  return resolved;
}

function ensurePrivateDirectory(projectRoot: string, target: string, authority: WhatsAppStateWriteAuthority): void {
  const root = path.resolve(projectRoot);
  assertInsideOrdinaryRoot(root, root);
  const resolved = path.resolve(target);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`WhatsApp private state path escapes the project root: ${target}`);
  }
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    authority.assertOwned();
    assertInsideOrdinaryRoot(root, current);
    const stat = lstatOrNull(current);
    if (stat?.isSymbolicLink()) throw new Error(`WhatsApp private state path is a symlink: ${current}`);
    if (stat && !stat.isDirectory()) {
      throw new Error(`WhatsApp private state path is not a directory: ${current}`);
    }
    if (!stat) {
      fs.mkdirSync(current, { mode: 0o700 });
      authority.assertOwned();
    }
    const verified = lstatOrNull(current);
    if (!verified || verified.isSymbolicLink() || !verified.isDirectory()) {
      throw new Error(`WhatsApp private directory could not be verified: ${current}`);
    }
    authority.assertOwned();
    chmodDirectoryByDescriptor(current, 0o700);
    authority.assertOwned();
  }
}

export interface WhatsAppPrivateStatePaths {
  projectRoot: string;
  storeDir: string;
  authDir: string;
  credentialsPath: string;
  pairingCodeFile: string;
}

export function preparePrivateWhatsAppState(
  projectRoot: string,
  authority: WhatsAppStateWriteAuthority,
): WhatsAppPrivateStatePaths {
  const root = path.resolve(projectRoot);
  const storeDir = path.join(root, 'store');
  const authDir = path.join(storeDir, 'auth');
  const credentialsPath = path.join(authDir, 'creds.json');
  const pairingCodeFile = path.join(storeDir, 'pairing-code.txt');
  ensurePrivateDirectory(root, authDir, authority);
  const pairingStat = lstatOrNull(assertInsideOrdinaryRoot(root, pairingCodeFile));
  if (pairingStat?.isSymbolicLink() || (pairingStat && !pairingStat.isFile())) {
    throw new Error(`WhatsApp pairing-code path must be an ordinary file: ${pairingCodeFile}`);
  }
  if (pairingStat) {
    assertSingletonFile(pairingStat, pairingCodeFile, 'WhatsApp pairing-code path');
    authority.assertOwned();
    const fd = openSingletonFile(pairingCodeFile, fs.constants.O_RDONLY, 'WhatsApp pairing-code path');
    try {
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    authority.assertOwned();
  }
  return { projectRoot: root, storeDir, authDir, credentialsPath, pairingCodeFile };
}

export function secureAndVerifyPrivateAuthTree(
  projectRoot: string,
  directory: string,
  authority: WhatsAppStateWriteAuthority,
): void {
  const root = path.resolve(projectRoot);
  const target = assertInsideOrdinaryRoot(root, directory);
  const stat = lstatOrNull(target);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`WhatsApp auth path must be an ordinary directory: ${target}`);
  }
  authority.assertOwned();
  chmodDirectoryByDescriptor(target, 0o700);
  authority.assertOwned();
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    const child = path.join(target, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`WhatsApp auth tree contains a symlink: ${child}`);
    if (entry.isDirectory()) {
      secureAndVerifyPrivateAuthTree(root, child, authority);
      continue;
    }
    if (!entry.isFile()) throw new Error(`WhatsApp auth tree contains a non-file entry: ${child}`);
    const childStat = lstatOrNull(assertInsideOrdinaryRoot(root, child));
    if (!childStat || childStat.isSymbolicLink() || !childStat.isFile()) {
      throw new Error(`WhatsApp auth entry is not an ordinary file: ${child}`);
    }
    assertSingletonFile(childStat, child, 'WhatsApp auth entry');
    authority.assertOwned();
    const fd = openSingletonFile(child, fs.constants.O_RDONLY, 'WhatsApp auth entry');
    try {
      fs.fchmodSync(fd, 0o600);
      const secured = fs.fstatSync(fd);
      assertSingletonFile(secured, child, 'WhatsApp auth entry');
      if ((secured.mode & 0o777) !== 0o600) {
        throw new Error(`WhatsApp auth file is not private after chmod: ${child}`);
      }
    } finally {
      fs.closeSync(fd);
    }
    authority.assertOwned();
  }
  authority.assertOwned();
  const finalStat = fs.lstatSync(target);
  if (finalStat.isSymbolicLink() || !finalStat.isDirectory() || (finalStat.mode & 0o777) !== 0o700) {
    throw new Error(`WhatsApp auth directory is not private: ${target}`);
  }
  authority.assertOwned();
}

export function writePrivatePairingCode(
  projectRoot: string,
  pairingCodeFile: string,
  code: string,
  authority: WhatsAppStateWriteAuthority,
): void {
  authority.assertOwned();
  const target = assertInsideOrdinaryRoot(projectRoot, pairingCodeFile);
  const stat = lstatOrNull(target);
  if (stat?.isSymbolicLink() || (stat && !stat.isFile())) {
    throw new Error(`WhatsApp pairing-code path must be an ordinary file: ${target}`);
  }
  if (stat) assertSingletonFile(stat, target, 'WhatsApp pairing-code path');
  const expectedTarget = privateFileFingerprint(target, 'WhatsApp pairing-code path');
  const parent = path.dirname(target);
  const parentFd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let parentStat: fs.Stats;
  try {
    parentStat = fs.fstatSync(parentFd);
    if (!parentStat.isDirectory()) throw new Error(`WhatsApp pairing-code parent is not a directory: ${parent}`);
    const visibleParent = fs.lstatSync(parent);
    if (
      visibleParent.isSymbolicLink() ||
      !visibleParent.isDirectory() ||
      visibleParent.dev !== parentStat.dev ||
      visibleParent.ino !== parentStat.ino
    ) {
      throw new Error(`WhatsApp pairing-code parent changed during verification: ${parent}`);
    }
  } finally {
    fs.closeSync(parentFd);
  }
  const temporary = `.${path.basename(target)}.private-${process.pid}-${randomBytes(8).toString('hex')}`;
  const displaced = `.${path.basename(target)}.displaced-${process.pid}-${randomBytes(8).toString('hex')}`;
  authority.assertOwned();
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      PINNED_DIRECTORY_ATOMIC_WRITE,
      path.basename(target),
      temporary,
      displaced,
      JSON.stringify({ device: parentStat.dev, inode: parentStat.ino }),
      JSON.stringify(expectedTarget),
    ],
    {
      cwd: parent,
      input: code,
      encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'pipe'],
    },
  );
  authority.assertOwned();
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`WhatsApp pairing-code atomic write failed: ${result.stderr.trim() || `exit ${result.status}`}`);
  }
  assertInsideOrdinaryRoot(projectRoot, target);
  const writtenFd = openSingletonFile(target, fs.constants.O_RDONLY, 'WhatsApp pairing-code path');
  try {
    fs.fchmodSync(writtenFd, 0o600);
    const secured = fs.fstatSync(writtenFd);
    if ((secured.mode & 0o777) !== 0o600) {
      throw new Error(`WhatsApp pairing code is not private after chmod: ${target}`);
    }
    if (fs.readFileSync(writtenFd, 'utf8') !== code) {
      throw new Error(`WhatsApp pairing code content verification failed: ${target}`);
    }
  } finally {
    fs.closeSync(writtenFd);
  }
  authority.assertOwned();
}

export function removePrivatePairingCode(
  projectRoot: string,
  pairingCodeFile: string,
  authority: WhatsAppStateWriteAuthority,
): void {
  authority.assertOwned();
  const target = assertInsideOrdinaryRoot(projectRoot, pairingCodeFile);
  const stat = lstatOrNull(target);
  if (!stat) return;
  assertSingletonFile(stat, target, 'WhatsApp pairing-code path');
  const expectedTarget = privateFileFingerprint(target, 'WhatsApp pairing-code path');
  const parent = path.dirname(target);
  const parentFd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let parentStat: fs.Stats;
  try {
    parentStat = fs.fstatSync(parentFd);
    if (!parentStat.isDirectory()) throw new Error(`WhatsApp pairing-code parent is not a directory: ${parent}`);
    const visibleParent = fs.lstatSync(parent);
    if (
      visibleParent.isSymbolicLink() ||
      !visibleParent.isDirectory() ||
      visibleParent.dev !== parentStat.dev ||
      visibleParent.ino !== parentStat.ino
    ) {
      throw new Error(`WhatsApp pairing-code parent changed during verification: ${parent}`);
    }
  } finally {
    fs.closeSync(parentFd);
  }
  const displaced = `.${path.basename(target)}.removed-${process.pid}-${randomBytes(8).toString('hex')}`;
  authority.assertOwned();
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      PINNED_DIRECTORY_ATOMIC_REMOVE,
      path.basename(target),
      displaced,
      JSON.stringify({ device: parentStat.dev, inode: parentStat.ino }),
      JSON.stringify(expectedTarget),
    ],
    { cwd: parent, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] },
  );
  authority.assertOwned();
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`WhatsApp pairing-code atomic removal failed: ${result.stderr.trim() || `exit ${result.status}`}`);
  }
  if (lstatOrNull(target)) throw new Error(`WhatsApp pairing code still exists after removal: ${target}`);
}

export function readPersistedWhatsAppCredentials(credentialsPath: string): PersistedWhatsAppCredentials {
  let fd: number;
  try {
    fd = openSingletonFile(credentialsPath, fs.constants.O_RDONLY, 'WhatsApp credentials');
  } catch (error) {
    throw new Error(`WhatsApp credentials must be an ordinary file (single link) and readable: ${credentialsPath}`, {
      cause: error,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch (error) {
    throw new Error(`WhatsApp credentials are not valid JSON: ${credentialsPath}`, { cause: error });
  } finally {
    fs.closeSync(fd);
  }
  const candidate = parsed as { registered?: unknown; me?: { id?: unknown } };
  if (
    candidate?.registered !== true ||
    typeof candidate.me?.id !== 'string' ||
    candidate.me.id.trim() !== candidate.me.id ||
    !/^[^\s@]+(?::[^\s@]+)?@s\.whatsapp\.net$/.test(candidate.me.id)
  ) {
    throw new Error('WhatsApp credentials do not contain a registered account identity');
  }
  return candidate as PersistedWhatsAppCredentials;
}

export async function persistAndVerifyWhatsAppCredentials(
  saveCreds: () => Promise<void>,
  options: {
    credentialsPath: string;
    timeoutMs?: number;
    pollMs?: number;
    now?: () => number;
    wait?: (delayMs: number) => Promise<void>;
    beforeVerify?: () => void;
  },
): Promise<PersistedWhatsAppCredentials> {
  await saveCreds();
  const timeoutMs = options.timeoutMs ?? 5_000;
  const pollMs = options.pollMs ?? 25;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((delayMs: number) => new Promise((resolve) => setTimeout(resolve, delayMs)));
  const deadline = now() + timeoutMs;
  let lastError: unknown;
  do {
    try {
      options.beforeVerify?.();
      return readPersistedWhatsAppCredentials(options.credentialsPath);
    } catch (error) {
      lastError = error;
    }
    if (now() >= deadline) break;
    await wait(pollMs);
  } while (true);
  throw new Error('WhatsApp saveCreds completed without durable registered credentials', {
    cause: lastError,
  });
}
