import { productFailure, type ProductFailure } from '../i18n/product-errors.js';
import { execFile } from 'node:child_process';
import fs from 'fs';
import path from 'path';

import {
  findHandbookChapterFile,
  findHandbookDocumentFile,
  parseChapterSource,
  type HandbookChapterFileRef,
  type HandbookCollection,
} from './handbook.js';

export interface HandbookChapterVersion {
  commit: string;
  date: string;
  subject: string;
  isSync: boolean;
  pathAtCommit: string;
}

export interface HandbookDiffSource {
  collection: HandbookCollection;
  slug: string;
  base: {
    commit: string;
    date: string;
    subject: string;
    pathAtCommit: string;
    markdown: string;
  };
  current: { markdown: string };
}

export type HandbookDiffResult =
  { ok: true; value: HandbookDiffSource } | { ok: false; status: 400 | 404; error: string; failure: ProductFailure };

const HASH_RE = /^[0-9a-f]{7,40}$/;
const SYNC_MARKER = 'handbook-sync:';
const LOG_FORMAT = '%x1e%H%x1f%cI%x1f%s';

export interface HandbookGitOptions {
  rootDir?: string;
  repoDir?: string;
}

const GIT_CACHE_TTL_MS = 30_000;
const GIT_CACHE_MAX_ENTRIES = 200;

type GitOutcome = { ok: true; stdout: string } | { ok: false; error: Error };
const gitCache = new Map<string, { expiresAt: number; outcome: GitOutcome }>();
const gitInflight = new Map<string, Promise<GitOutcome>>();

export function clearHandbookGitCache(): void {
  gitCache.clear();
  gitInflight.clear();
}

function runGit(args: string[], repoDir: string): Promise<GitOutcome> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd: repoDir, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 10_000 },
      (error, stdout) => {
        if (error) resolve({ ok: false, error });
        else resolve({ ok: true, stdout });
      },
    );
  });
}

async function git(args: string[], repoDir: string): Promise<string> {
  const key = JSON.stringify([repoDir, args]);
  const now = Date.now();
  const hit = gitCache.get(key);
  let outcome: GitOutcome;
  if (hit && hit.expiresAt > now) {
    outcome = hit.outcome;
  } else {
    let pending = gitInflight.get(key);
    if (!pending) {
      pending = runGit(args, repoDir).finally(() => gitInflight.delete(key));
      gitInflight.set(key, pending);
    }
    outcome = await pending;
    const transient =
      !outcome.ok && ((outcome.error as { killed?: boolean }).killed || /timed out/i.test(outcome.error.message));
    if (!transient) {
      gitCache.delete(key);
      gitCache.set(key, { expiresAt: Date.now() + GIT_CACHE_TTL_MS, outcome });
      while (gitCache.size > GIT_CACHE_MAX_ENTRIES) {
        const oldest = gitCache.keys().next().value;
        if (oldest === undefined) break;
        gitCache.delete(oldest);
      }
    }
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.stdout;
}

function pathFromStatusLines(lines: string[]): string | null {
  for (const line of lines) {
    const fields = line.split('\t');
    if (fields.length >= 3 && /^[RC]\d*$/.test(fields[0])) return fields[2];
    if (fields.length >= 2 && /^[ACDMRTUXB]\d*$/.test(fields[0])) return fields[1];
  }
  return null;
}

function parseLog(raw: string): HandbookChapterVersion[] {
  return raw
    .split('\x1e')
    .map((record) => record.trim())
    .filter(Boolean)
    .flatMap((record) => {
      const [header = '', ...body] = record.split(/\r?\n/);
      const [commit, date, subject = ''] = header.split('\x1f');
      const pathAtCommit = pathFromStatusLines(body.filter(Boolean));
      if (!HASH_RE.test(commit) || !pathAtCommit) return [];
      return [{ commit, date, subject, isSync: subject.includes(SYNC_MARKER), pathAtCommit }];
    });
}

function repoRelativePath(file: HandbookChapterFileRef, repoDir: string): string | null {
  const relative = path.relative(repoDir, file.absPath);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return null;
  return relative.split(path.sep).join('/');
}

async function documentHistory(
  file: HandbookChapterFileRef,
  repoDir: string,
  limit: number | null,
): Promise<HandbookChapterVersion[]> {
  const relPath = repoRelativePath(file, repoDir);
  if (!relPath) return [];
  const args = ['log', '--follow'];
  if (limit !== null) args.push('-n', String(limit));
  args.push(`--format=${LOG_FORMAT}`, '--name-status', '--', relPath);
  try {
    return parseLog(await git(args, repoDir));
  } catch {
    return [];
  }
}

async function listVersionsForFile(
  file: HandbookChapterFileRef | null,
  options: HandbookGitOptions,
): Promise<HandbookChapterVersion[] | null> {
  if (!file) return null;
  const repoDir = options.repoDir ? path.resolve(options.repoDir) : process.cwd();
  return await documentHistory(file, repoDir, 20);
}

export async function listHandbookDocumentVersions(
  collection: HandbookCollection,
  slug: string,
  options: HandbookGitOptions = {},
): Promise<HandbookChapterVersion[] | null> {
  return listVersionsForFile(findHandbookDocumentFile(collection, slug, options.rootDir), options);
}

export async function listHandbookChapterVersions(
  slug: string,
  options: HandbookGitOptions = {},
): Promise<HandbookChapterVersion[] | null> {
  return listVersionsForFile(findHandbookChapterFile(slug, options.rootDir), options);
}

export function resolveDefaultBase(versions: HandbookChapterVersion[]): HandbookChapterVersion | null {
  return versions.find((version) => version.isSync) ?? versions[1] ?? versions[0] ?? null;
}

async function resolveExplicitBase(
  hash: string,
  file: HandbookChapterFileRef,
  repoDir: string,
): Promise<HandbookChapterVersion | null> {
  let fullHash: string;
  try {
    fullHash = (await git(['rev-parse', '--verify', `${hash}^{commit}`], repoDir)).trim();
  } catch {
    return null;
  }

  const currentPath = repoRelativePath(file, repoDir);
  if (!currentPath) return null;
  const lineage = await documentHistory(file, repoDir, null);
  let nearestAncestor: HandbookChapterVersion | undefined;
  for (const version of lineage) {
    try {
      await git(['merge-base', '--is-ancestor', version.commit, fullHash], repoDir);
      nearestAncestor = version;
      break;
    } catch {}
  }
  const candidates = [
    ...new Set([nearestAncestor?.pathAtCommit, currentPath, ...lineage.map((version) => version.pathAtCommit)]),
  ].filter((candidate): candidate is string => Boolean(candidate));
  let pathAtCommit: string | undefined;
  for (const candidate of candidates) {
    try {
      await git(['cat-file', '-e', `${fullHash}:${candidate}`], repoDir);
      pathAtCommit = candidate;
      break;
    } catch {}
  }
  if (!pathAtCommit) return null;

  try {
    const metadata = await git(['show', '-s', '--format=%H%x1f%cI%x1f%s', fullHash], repoDir);
    const [commit, date, subject = ''] = metadata.trim().split('\x1f');
    if (!HASH_RE.test(commit)) return null;
    return { commit, date, subject, isSync: subject.includes(SYNC_MARKER), pathAtCommit };
  } catch {
    return null;
  }
}

async function readDiffForFile(
  file: HandbookChapterFileRef | null,
  baseHash: string | null,
  options: HandbookGitOptions,
): Promise<HandbookDiffResult> {
  if (!file)
    return {
      ok: false,
      status: 404,
      error: 'handbook document not found',
      failure: productFailure('handbook_not_found', {}),
    };
  if (baseHash !== null && !HASH_RE.test(baseHash)) {
    return {
      ok: false,
      status: 400,
      error: 'base must be an abbreviated or full commit hash',
      failure: productFailure('handbook_base_invalid', {}),
    };
  }
  const repoDir = options.repoDir ? path.resolve(options.repoDir) : process.cwd();
  const base =
    baseHash === null
      ? resolveDefaultBase(await documentHistory(file, repoDir, 20))
      : await resolveExplicitBase(baseHash, file, repoDir);
  if (!base) {
    return {
      ok: false,
      status: 404,
      failure: productFailure(baseHash === null ? 'handbook_history_missing' : 'handbook_base_not_in_history', {}),
      error:
        baseHash === null
          ? 'document has no committed history to diff against'
          : 'base commit is not in this document history',
    };
  }

  let baseRaw: string;
  try {
    baseRaw = await git(['show', `${base.commit}:${base.pathAtCommit}`], repoDir);
  } catch {
    return {
      ok: false,
      status: 404,
      error: 'document does not exist at the base commit',
      failure: productFailure('handbook_base_document_missing', {}),
    };
  }
  let currentRaw: string;
  try {
    currentRaw = fs.readFileSync(file.absPath, 'utf8');
  } catch {
    return {
      ok: false,
      status: 404,
      error: 'handbook document not found',
      failure: productFailure('handbook_not_found', {}),
    };
  }
  return {
    ok: true,
    value: {
      collection: file.collection,
      slug: file.slug,
      base: {
        commit: base.commit,
        date: base.date,
        subject: base.subject,
        pathAtCommit: base.pathAtCommit,
        markdown: parseChapterSource(baseRaw).markdown,
      },
      current: { markdown: parseChapterSource(currentRaw).markdown },
    },
  };
}

export async function readHandbookDocumentDiffSource(
  collection: HandbookCollection,
  slug: string,
  baseHash: string | null,
  options: HandbookGitOptions = {},
): Promise<HandbookDiffResult> {
  return await readDiffForFile(findHandbookDocumentFile(collection, slug, options.rootDir), baseHash, options);
}

export async function readHandbookDiffSource(
  slug: string,
  baseHash: string | null,
  options: HandbookGitOptions = {},
): Promise<HandbookDiffResult> {
  return await readDiffForFile(findHandbookChapterFile(slug, options.rootDir), baseHash, options);
}
