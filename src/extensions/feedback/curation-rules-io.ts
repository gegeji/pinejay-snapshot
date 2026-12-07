import fs from 'fs/promises';
import { readFileSync } from 'fs';
import path from 'path';
import lockfile from 'proper-lockfile';

export type Section = '手写规则' | '反馈自动追加' | 'Hermes 综合归档';

const LOCK_OPTS = { retries: { retries: 5, minTimeout: 50 } } as const;

export async function withCurationLock<T>(filePath: string, fn: () => Promise<T> | T): Promise<T> {
  const release = await lockfile.lock(filePath, LOCK_OPTS);
  try {
    return await fn();
  } finally {
    await release();
  }
}

export const MANUAL_SUBSECTION_BY_SCOPE: Readonly<Record<string, string>> = {
  global: '### 全局规则',
  AI: '### AI 频道专项',
  Deep: '### Deep 频道专项',
  News: '### News 频道专项',
  Email: '### Email 摘要专项',
};

export function manualSubsectionForScope(scope: string | null | undefined): string {
  if (!scope) return '### 全局规则';
  return MANUAL_SUBSECTION_BY_SCOPE[scope] ?? '### 全局规则';
}

export async function readSection(filePath: string, section: Section): Promise<string> {
  const txt = await fs.readFile(filePath, 'utf-8');
  return extractSection(txt, section);
}

export const readSectionInLock = readSection;

export async function readAllSectionsInLock(
  filePath: string,
  sections: readonly Section[],
): Promise<Record<Section, string>> {
  const txt = await fs.readFile(filePath, 'utf-8');
  const out = {} as Record<Section, string>;
  for (const s of sections) {
    out[s] = extractSection(txt, s);
  }
  return out;
}

export function readSectionSync(filePath: string, section: Section): string {
  const txt = readFileSync(filePath, 'utf-8');
  return extractSection(txt, section);
}

export async function appendToAutoSection(filePath: string, line: string): Promise<void> {
  await appendToSection(filePath, '反馈自动追加', line);
}

export async function appendToSection(filePath: string, section: Section, line: string): Promise<void> {
  await withCurationLock(filePath, () => appendInSectionAtInLock(filePath, section, line));
}

export async function appendInSectionAtInLock(filePath: string, section: Section, line: string): Promise<void> {
  const txt = await fs.readFile(filePath, 'utf-8');
  const newTxt = appendInSection(txt, section, line);
  await atomicReplace(filePath, newTxt);
}

export async function removeLineFromSection(
  filePath: string,
  section: Section,
  ruleId: string,
): Promise<string | null> {
  return withCurationLock(filePath, () => removeLineFromSectionAtInLock(filePath, section, ruleId));
}

export async function removeLineFromSectionAtInLock(
  filePath: string,
  section: Section,
  ruleId: string,
): Promise<string | null> {
  const txt = await fs.readFile(filePath, 'utf-8');
  const short = ruleId.replace(/^fb-/, '');
  const head = `## ${section}`;
  const bounds = findTopLevelSection(txt, head);
  if (!bounds) return null;
  const sectionBody = txt.slice(bounds.idx + head.length, bounds.end);
  const lines = sectionBody.split('\n');

  let removed: string | null = null;
  const kept: string[] = [];
  for (const l of lines) {
    if (removed === null && l.trim().startsWith('-') && lineMatchesFb(l, short)) {
      removed = l;
      continue;
    }
    kept.push(l);
  }
  if (removed === null) return null;

  const newTxt = txt.slice(0, bounds.idx + head.length) + kept.join('\n') + txt.slice(bounds.end);
  await atomicReplace(filePath, newTxt);
  return removed;
}

export async function appendToManualSubsection(filePath: string, subsection: string, line: string): Promise<void> {
  await withCurationLock(filePath, () => appendToManualSubsectionInLock(filePath, subsection, line));
}

export async function appendToManualSubsectionInLock(
  filePath: string,
  subsection: string,
  line: string,
): Promise<void> {
  const txt = await fs.readFile(filePath, 'utf-8');
  const manualHead = '## 手写规则';
  const bounds = findTopLevelSection(txt, manualHead);
  if (!bounds) throw new Error('section "手写规则" not found');
  const manualBody = txt.slice(bounds.idx + manualHead.length, bounds.end);

  const subIdxInBody = manualBody.indexOf(subsection);
  let newTxt: string;
  if (subIdxInBody < 0) {
    const trimmedSection = txt.slice(bounds.idx, bounds.end).trimEnd();
    const caveat = `${line}  <!-- promotion-fallback: target subsection "${subsection}" not found -->`;
    newTxt = trimmedSection + '\n' + caveat + '\n\n' + (bounds.hasNext ? txt.slice(bounds.end).trimStart() : '');
    newTxt = txt.slice(0, bounds.idx) + newTxt;
  } else {
    const subStartAbs = bounds.idx + manualHead.length + subIdxInBody;
    const searchLimit = Math.max(subStartAbs + subsection.length, bounds.end);
    const afterSub = txt.slice(subStartAbs + subsection.length, searchLimit);
    const nextSubRel = afterSub.search(/\n### /);
    const subEndAbs =
      subStartAbs +
      subsection.length +
      (nextSubRel < 0 ? Math.max(0, bounds.end - subStartAbs - subsection.length) : nextSubRel);
    const before = txt.slice(0, subEndAbs).trimEnd();
    const after = txt.slice(subEndAbs);
    newTxt = before + '\n' + line + '\n' + (after.startsWith('\n') ? after : '\n' + after);
  }

  await atomicReplace(filePath, newTxt);
}

function lineMatchesFb(line: string, short: string): boolean {
  const re = new RegExp(`fb=${escapeRegExp(short)}(?![a-zA-Z0-9_-])`);
  return re.test(line);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function atomicReplace(filePath: string, contents: string): Promise<void> {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath, '.md');
  const backupDir = path.join(dir, `.${base}.bak`);
  await fs.mkdir(backupDir, { recursive: true });
  try {
    const old = await fs.readFile(filePath, 'utf-8');
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    await fs.writeFile(path.join(backupDir, `${ts}.md`), old);
    await pruneBackups(backupDir, 5);
  } catch {}
  const tmp = `${filePath}.${process.pid}.tmp`;
  const fh = await fs.open(tmp, 'w');
  try {
    await fh.writeFile(contents);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, filePath);
  try {
    const dirFh = await fs.open(dir, 'r');
    try {
      await dirFh.sync();
    } finally {
      await dirFh.close();
    }
  } catch {}
}

function findTopLevelSection(txt: string, head: string): { idx: number; end: number; hasNext: boolean } | null {
  const idx = txt.indexOf(head);
  if (idx < 0) return null;
  const after = txt.slice(idx + head.length);
  const nextRel = after.search(/\n## [^\n]/);
  const hasNext = nextRel >= 0;
  const end = idx + head.length + (hasNext ? nextRel : after.length);
  return { idx, end, hasNext };
}

function extractSection(txt: string, section: Section): string {
  const head = `## ${section}`;
  const bounds = findTopLevelSection(txt, head);
  if (!bounds) throw new Error(`section "${section}" not found`);
  return txt.slice(bounds.idx + head.length, bounds.end);
}

function appendInSection(txt: string, section: Section, line: string): string {
  const head = `## ${section}`;
  const bounds = findTopLevelSection(txt, head);
  if (!bounds) throw new Error(`section "${section}" not found`);
  return (
    txt.slice(0, bounds.end).trimEnd() +
    '\n' +
    line +
    '\n\n' +
    (bounds.hasNext ? txt.slice(bounds.end).trimStart() : '')
  );
}

async function pruneBackups(dir: string, keep: number): Promise<void> {
  const entries = (await fs.readdir(dir)).sort();
  while (entries.length > keep) {
    const oldest = entries.shift()!;
    await fs.unlink(path.join(dir, oldest));
  }
}
