import { message, type MessageRef } from '../i18n/messages.js';
import fs from 'fs';
import path from 'path';

export type HandbookCollection = 'system' | 'learning' | 'operations';

export interface HandbookChapterSummary {
  id: string;
  collection: HandbookCollection;
  slug: string;
  sectionId: string;
  order: number;
  publishedOn: string | null;
  title: string;
  titleMessage?: MessageRef;
  summary: string | null;
  sourcePath: string;
  legacySlug: string | null;
  route: string;
}

export interface HandbookChapter extends HandbookChapterSummary {
  markdown: string;
  updatedAtMs: number;
}

export interface HandbookSectionSummary {
  id: string;
  title: string;
  titleMessage?: MessageRef;
  order: number;
  collection: HandbookCollection;
  chapters: HandbookChapterSummary[];
}

export interface HandbookCatalog {
  sections: HandbookSectionSummary[];
  chapters: HandbookChapterSummary[];
}

const SYSTEM_FILE_RE = /^(\d{2})-([a-z0-9][a-z0-9-]*)\.md$/;
const LEARNING_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*\.md$/;
const LEARNING_DATE_RE = /^(\d{4}-\d{2}-\d{2})-/;
const SLUG_RE = /^(?:[A-Za-z0-9_-]|%[0-9A-F]{2})+$/;
const SECTION_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export class HandbookCatalogError extends Error {
  readonly code: 'duplicate_document_id';

  constructor(ids: string[]) {
    super(`duplicate handbook document id(s): ${ids.join(', ')}`);
    this.name = 'HandbookCatalogError';
    this.code = 'duplicate_document_id';
  }
}

interface HandbookChapterFileEntry {
  fileName: string;
  order: number;
  publishedOn: string | null;
  slug: string;
  absPath: string;
  sourcePath: string;
  collection: HandbookCollection;
  legacySlug: string | null;
  containmentRoot: string;
}

interface HandbookSectionDefinition {
  id: string;
  title: string;
  titleMessage?: MessageRef;
  order: number;
  collection: HandbookCollection;
}

const UNCLASSIFIED: Record<HandbookCollection, HandbookSectionDefinition> = {
  system: {
    id: 'system-unclassified',
    title: '系统设计 · 待分类',
    titleMessage: message('handbook.section.systemUnclassified', {}),
    order: Number.MAX_SAFE_INTEGER - 2,
    collection: 'system',
  },
  learning: {
    id: 'learning-unclassified',
    title: '技术分析 · 待分类',
    titleMessage: message('handbook.section.learningUnclassified', {}),
    order: Number.MAX_SAFE_INTEGER - 1,
    collection: 'learning',
  },
  operations: {
    id: 'operations-unclassified',
    title: '运行登记 · 待分类',
    titleMessage: message('handbook.section.operationsUnclassified', {}),
    order: Number.MAX_SAFE_INTEGER,
    collection: 'operations',
  },
};

function defaultHandbookDir(): string {
  return path.resolve(process.cwd(), 'docs', 'design');
}

interface ApprovedRoot {
  lexical: string;
  real: string;
}

function approvedRoot(root: string): ApprovedRoot | null {
  const lexical = path.resolve(root);
  try {
    const stat = fs.lstatSync(lexical);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const real = fs.realpathSync.native(lexical);
    return { lexical, real };
  } catch {
    return null;
  }
}

function containedRealFile(absPath: string, root: string): string | null {
  const approved = approvedRoot(root);
  if (!approved) return null;
  const lexical = path.resolve(absPath);
  if (!lexical.startsWith(approved.lexical + path.sep)) return null;
  try {
    const relativeParts = path.relative(approved.lexical, lexical).split(path.sep);
    let cursor = approved.lexical;
    for (const part of relativeParts) {
      cursor = path.join(cursor, part);
      if (fs.lstatSync(cursor).isSymbolicLink()) return null;
    }
    const stat = fs.lstatSync(lexical);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const real = fs.realpathSync.native(lexical);
    return real.startsWith(approved.real + path.sep) ? real : null;
  } catch {
    return null;
  }
}

export interface ParsedChapterFile {
  title: string | null;
  summary: string | null;
  section: string | null;
  markdown: string;
}

export function parseChapterSource(raw: string): ParsedChapterFile {
  const normalized = raw.codePointAt(0) === 0xfeff ? raw.slice(1) : raw;
  if (!normalized.startsWith('---\n') && !normalized.startsWith('---\r\n')) {
    return { title: null, summary: null, section: null, markdown: normalized };
  }
  const closing = normalized.indexOf('\n---', 3);
  if (closing === -1) {
    return { title: null, summary: null, section: null, markdown: normalized };
  }
  const fmBlock = normalized.slice(normalized.indexOf('\n') + 1, closing);
  const afterClosing = normalized.indexOf('\n', closing + 1);
  const markdown = afterClosing === -1 ? '' : normalized.slice(afterClosing + 1).replace(/^\s*\n/, '');
  let title: string | null = null;
  let summary: string | null = null;
  let section: string | null = null;
  for (const line of fmBlock.split(/\r?\n/)) {
    const sep = line.indexOf(':');
    if (sep === -1) continue;
    const key = line.slice(0, sep).trim();
    const value = line.slice(sep + 1).trim();
    if (key === 'title' && value) title = value;
    if (key === 'summary' && value) summary = value;
    if (key === 'section' && SECTION_ID_RE.test(value)) section = value;
  }
  return { title, summary, section, markdown };
}

function titleFromMarkdown(markdown: string): string | null {
  const heading = /^#\s+(.+)$/m.exec(markdown);
  return heading ? heading[1].trim() : null;
}

function repositoryRootForHandbookDir(dir: string): string | null {
  const docsDir = path.dirname(dir);
  if (path.basename(dir) !== 'design' || path.basename(docsDir) !== 'docs') return null;
  return path.dirname(docsDir);
}

function isCollection(value: unknown): value is HandbookCollection {
  return value === 'system' || value === 'learning' || value === 'operations';
}

const BUILTIN_SECTION_TITLES: Record<string, { title: string; titleMessage: MessageRef }> = {
  guide: { title: '入门', titleMessage: message('handbook.section.guide', {}) },
  'reference-architecture': {
    title: '架构与扩展',
    titleMessage: message('handbook.section.referenceArchitecture', {}),
  },
  'system-foundations': { title: '系统基础', titleMessage: message('handbook.section.systemFoundations', {}) },
  'system-domains': { title: '领域子系统', titleMessage: message('handbook.section.systemDomains', {}) },
  'system-capabilities': { title: '工具与协作', titleMessage: message('handbook.section.systemCapabilities', {}) },
  'system-operations': { title: '运维与开发', titleMessage: message('handbook.section.systemOperations', {}) },
  'operations-live': { title: '活动登记', titleMessage: message('handbook.section.operationsLive', {}) },
};

function readSectionDefinitions(handbookDir: string): HandbookSectionDefinition[] {
  const file = path.join(handbookDir, 'sections.json');
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { sections?: unknown };
    if (!Array.isArray(parsed.sections)) return [];
    const seen = new Set<string>();
    return parsed.sections.flatMap((candidate) => {
      if (!candidate || typeof candidate !== 'object') return [];
      const value = candidate as Record<string, unknown>;
      if (
        typeof value.id !== 'string' ||
        !SECTION_ID_RE.test(value.id) ||
        seen.has(value.id) ||
        typeof value.title !== 'string' ||
        value.title.trim().length === 0 ||
        typeof value.order !== 'number' ||
        !Number.isFinite(value.order) ||
        !isCollection(value.collection)
      ) {
        return [];
      }
      seen.add(value.id);
      const builtin = BUILTIN_SECTION_TITLES[value.id];
      return [
        {
          id: value.id,
          title: value.title.trim(),
          order: value.order,
          collection: value.collection,
          ...(builtin?.title === value.title.trim() ? { titleMessage: builtin.titleMessage } : {}),
        },
      ];
    });
  } catch {
    return [];
  }
}

function walkFiles(root: string): string[] {
  const approved = approvedRoot(root);
  if (!approved) return [];
  const files: string[] = [];
  const visit = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(absPath);
      else if (entry.isFile()) files.push(absPath);
    }
  };
  visit(approved.lexical);
  return files;
}

function relativeSourcePath(root: string, absPath: string, prefix: string): string {
  return path.posix.join(prefix, path.relative(root, absPath).split(path.sep).join('/'));
}

function encodePathComponent(component: string): string {
  let encoded = '';
  for (const byte of Buffer.from(component, 'utf8')) {
    const isDigit = byte >= 0x30 && byte <= 0x39;
    const isUpper = byte >= 0x41 && byte <= 0x5a;
    const isLower = byte >= 0x61 && byte <= 0x7a;
    if (isDigit || isUpper || isLower || byte === 0x5f || byte === 0x2d) {
      encoded += String.fromCharCode(byte);
    } else {
      encoded += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return encoded.replaceAll('--', '%2D%2D');
}

function slugFromRelativePath(relativeWithoutExtension: string): string {
  return relativeWithoutExtension.split(path.sep).map(encodePathComponent).join('--');
}

function slugFromNestedSystemPath(handbookDir: string, absPath: string, leafSlug: string): string {
  const relDir = path.relative(handbookDir, path.dirname(absPath));
  if (!relDir || relDir === '.') return encodePathComponent(leafSlug);
  return slugFromRelativePath(path.join(relDir, leafSlug));
}

function systemChapterFiles(handbookDir: string): HandbookChapterFileEntry[] {
  return walkFiles(handbookDir).flatMap((absPath) => {
    const fileName = path.basename(absPath);
    const match = SYSTEM_FILE_RE.exec(fileName);
    if (!match) return [];
    if (!containedRealFile(absPath, handbookDir)) return [];
    const slug = slugFromNestedSystemPath(handbookDir, absPath, match[2]);
    if (!SLUG_RE.test(slug)) return [];
    return [
      {
        fileName,
        order: Number.parseInt(match[1], 10),
        publishedOn: null,
        slug,
        absPath,
        sourcePath: relativeSourcePath(handbookDir, absPath, 'docs/design'),
        collection: 'system' as const,
        legacySlug: path.dirname(absPath) === handbookDir ? slug : null,
        containmentRoot: handbookDir,
      },
    ];
  });
}

function learningChapterFiles(handbookDir: string): HandbookChapterFileEntry[] {
  const repoRoot = repositoryRootForHandbookDir(handbookDir);
  if (!repoRoot) return [];
  const learningDir = path.join(repoRoot, 'docs', 'learning');
  return walkFiles(learningDir).flatMap((absPath) => {
    const fileName = path.basename(absPath);
    if (!LEARNING_FILE_RE.test(fileName)) return [];
    if (!containedRealFile(absPath, learningDir)) return [];
    const relWithoutExt = path.relative(learningDir, absPath).slice(0, -3);
    const slug = slugFromRelativePath(relWithoutExt);
    if (!SLUG_RE.test(slug)) return [];
    const publishedOn = LEARNING_DATE_RE.exec(fileName)?.[1] ?? null;
    return [
      {
        fileName,
        order: publishedOn ? Number.parseInt(publishedOn.replaceAll('-', ''), 10) : 0,
        publishedOn,
        slug,
        absPath,
        sourcePath: relativeSourcePath(learningDir, absPath, 'docs/learning'),
        collection: 'learning' as const,
        legacySlug: null,
        containmentRoot: learningDir,
      },
    ];
  });
}

function chapterFiles(handbookDir: string): HandbookChapterFileEntry[] {
  if (!approvedRoot(handbookDir)) return [];
  const entries = [...systemChapterFiles(handbookDir), ...learningChapterFiles(handbookDir)];
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const id = `${entry.collection}:${entry.slug}`;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const duplicates = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort();
  if (duplicates.length > 0) throw new HandbookCatalogError(duplicates);
  return entries;
}

function resolveSectionId(
  entry: HandbookChapterFileEntry,
  parsedSectionId: string | null,
  definitions: ReadonlyMap<string, HandbookSectionDefinition>,
): string {
  const requested = parsedSectionId ? definitions.get(parsedSectionId) : null;
  return requested?.collection === entry.collection ? requested.id : UNCLASSIFIED[entry.collection].id;
}

function readChapterFromFile(
  entry: HandbookChapterFileEntry,
  definitions: ReadonlyMap<string, HandbookSectionDefinition>,
): HandbookChapter | null {
  const resolved = containedRealFile(entry.absPath, entry.containmentRoot);
  if (!resolved) return null;
  let raw: string;
  let mtimeMs: number;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
    mtimeMs = fs.statSync(resolved).mtimeMs;
  } catch {
    return null;
  }
  const parsed = parseChapterSource(raw);
  return {
    id: `${entry.collection}:${entry.slug}`,
    collection: entry.collection,
    slug: entry.slug,
    sectionId: resolveSectionId(entry, parsed.section, definitions),
    order: entry.order,
    publishedOn: entry.publishedOn,
    title: parsed.title ?? titleFromMarkdown(parsed.markdown) ?? entry.slug,
    summary: parsed.summary,
    sourcePath: entry.sourcePath,
    legacySlug: entry.legacySlug,
    route: `/docs/${entry.collection}/${encodeURIComponent(entry.slug)}`,
    markdown: parsed.markdown,
    updatedAtMs: Math.round(mtimeMs),
  };
}

function sortChapters(a: HandbookChapterSummary, b: HandbookChapterSummary): number {
  if (a.collection === 'learning' && b.collection === 'learning') {
    if (a.publishedOn !== b.publishedOn) return (b.publishedOn ?? '').localeCompare(a.publishedOn ?? '');
  } else if (a.order !== b.order) {
    return a.order - b.order;
  }
  return a.slug.localeCompare(b.slug);
}

function definitionsFor(handbookDir: string): Map<string, HandbookSectionDefinition> {
  return new Map(
    [...readSectionDefinitions(handbookDir), ...Object.values(UNCLASSIFIED)].map((definition) => [
      definition.id,
      definition,
    ]),
  );
}

export function listHandbookCatalog(rootDir?: string): HandbookCatalog {
  const handbookDir = rootDir ? path.resolve(rootDir) : defaultHandbookDir();
  if (!approvedRoot(handbookDir)) return { sections: [], chapters: [] };
  const definitions = definitionsFor(handbookDir);
  const chapters: HandbookChapterSummary[] = [];
  for (const entry of chapterFiles(handbookDir)) {
    const chapter = readChapterFromFile(entry, definitions);
    if (!chapter) continue;
    const { markdown: _markdown, updatedAtMs: _updatedAtMs, ...summary } = chapter;
    chapters.push(summary);
  }
  const bySection = new Map<string, HandbookChapterSummary[]>();
  for (const chapter of chapters) {
    const rows = bySection.get(chapter.sectionId) ?? [];
    rows.push(chapter);
    bySection.set(chapter.sectionId, rows);
  }
  const sections = [...bySection.entries()]
    .flatMap(([sectionId, rows]) => {
      const definition = definitions.get(sectionId);
      return definition ? [{ ...definition, chapters: rows.sort(sortChapters) }] : [];
    })
    .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  return { sections, chapters: sections.flatMap((section) => section.chapters) };
}

export function listHandbookChapters(rootDir?: string): HandbookChapterSummary[] {
  return listHandbookCatalog(rootDir).chapters;
}

export function readHandbookDocument(
  collection: HandbookCollection,
  slug: string,
  rootDir?: string,
): HandbookChapter | null {
  if (!isCollection(collection) || !SLUG_RE.test(slug)) return null;
  const handbookDir = rootDir ? path.resolve(rootDir) : defaultHandbookDir();
  const entry = chapterFiles(handbookDir).find(
    (candidate) => candidate.collection === collection && candidate.slug === slug,
  );
  return entry ? readChapterFromFile(entry, definitionsFor(handbookDir)) : null;
}

export function readHandbookChapter(slug: string, rootDir?: string): HandbookChapter | null {
  if (!SLUG_RE.test(slug)) return null;
  const handbookDir = rootDir ? path.resolve(rootDir) : defaultHandbookDir();
  const entry = chapterFiles(handbookDir).find((candidate) => candidate.legacySlug === slug);
  return entry ? readChapterFromFile(entry, definitionsFor(handbookDir)) : null;
}

export interface HandbookChapterFileRef {
  dir: string;
  fileName: string;
  absPath: string;
  sourcePath: string;
  collection: HandbookCollection;
  slug: string;
}

function fileRefFromEntry(entry: HandbookChapterFileEntry): HandbookChapterFileRef | null {
  const validated = containedRealFile(entry.absPath, entry.containmentRoot);
  const absPath = path.resolve(entry.absPath);
  return validated
    ? {
        dir: path.dirname(absPath),
        fileName: entry.fileName,
        absPath,
        sourcePath: entry.sourcePath,
        collection: entry.collection,
        slug: entry.slug,
      }
    : null;
}

export function findHandbookDocumentFile(
  collection: HandbookCollection,
  slug: string,
  rootDir?: string,
): HandbookChapterFileRef | null {
  if (!isCollection(collection) || !SLUG_RE.test(slug)) return null;
  const handbookDir = rootDir ? path.resolve(rootDir) : defaultHandbookDir();
  const entry = chapterFiles(handbookDir).find(
    (candidate) => candidate.collection === collection && candidate.slug === slug,
  );
  return entry ? fileRefFromEntry(entry) : null;
}

export function findHandbookChapterFile(slug: string, rootDir?: string): HandbookChapterFileRef | null {
  if (!SLUG_RE.test(slug)) return null;
  const handbookDir = rootDir ? path.resolve(rootDir) : defaultHandbookDir();
  const entry = chapterFiles(handbookDir).find((candidate) => candidate.legacySlug === slug);
  return entry ? fileRefFromEntry(entry) : null;
}
