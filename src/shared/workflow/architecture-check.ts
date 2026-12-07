import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { API, type NodeHandle, type Project } from 'typescript/unstable/sync';
import type { FileSystem } from 'typescript/unstable/fs';
import { SyntaxKind, type Node, type StringLiteral, type StringLiteralLikeNode } from 'typescript/unstable/ast';
import * as legacyTs from 'typescript-eslint-compiler';

import { codeShape } from './code-shape.js';
import {
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportExpression,
  isImportTypeNode,
  isLiteralTypeNode,
  isNamedExports,
  isNamedImports,
  isNewExpression,
  isStringLiteral,
  isStringLiteralLikeNode,
} from 'typescript/unstable/ast/is';

import { block, pass } from './checks.js';
import {
  matchingComponents,
  parseOwnership,
  type OwnershipComponent,
  type OwnershipConfig,
} from '../observability/ownership.js';
import { repoRoot } from './git.js';
import {
  PROCESS_ENV_VIA,
  compareDirectConfigReads,
  countLines,
  evaluateHarnessLimits,
  isConfigSource,
  measureFeatureMarkers,
  parseDirectConfigReads,
  parseForbiddenFeatureImports,
  measureForbiddenFeatureImports,
  evaluateForbiddenFeatureImports,
  compareForbiddenFeatureImports,
  type ForbiddenFeatureImport,
  parseFeatureMarkerCounts,
  parseHarnessLimits,
  processEnvLineCount,
  type DirectConfigRead,
  type FeatureMarkerCount,
  type HarnessLimits,
} from './harness-limits.js';
import { evaluateSourceCopies, type DuplicateSourcePair } from './source-duplicates.js';
import { evaluatePanelContract } from './panel-contract-check.js';
import type { WorkflowResult } from './types.js';

export { parseOwnership };
export type {
  ComponentLayer,
  OwnershipComponent,
  OwnershipConfig,
  SharedInterface,
} from '../observability/ownership.js';
export { parseHarnessLimits };
export type { DirectConfigRead, FeatureMarkerCount, HarnessLimits } from './harness-limits.js';

export const PRODUCTION_TYPESCRIPT_ROOTS = [
  '.agents/skills/',
  '.claude/skills/',
  'src/',
  'web/src/',
  'container/agent-runner/src/',
  'container/agent-runner/scripts/',
  'setup/',
  'scripts/',
] as const;

export const ARCHITECTURE_TSCONFIGS = [
  'tsconfig.json',
  'tsconfig.tools.json',
  'web/tsconfig.json',
  'container/agent-runner/tsconfig.json',
] as const;

export const PRODUCTION_TYPESCRIPT_EXCLUSIONS = [
  'declaration files (*.d.ts, *.d.mts, *.d.cts)',
  'unit/integration tests (*.test.*, *.spec.*)',
  'benchmark sources (*.bench.*)',
  '__tests__ directories',
  '__fixtures__ directories',
] as const;

export type ImportKind =
  | 'value'
  | 'type'
  | 'side-effect'
  | 're-export'
  | 'type-re-export'
  | 'dynamic-literal'
  | 'require-literal'
  | 'import-equals'
  | 'type-import-equals'
  | 'triple-slash-path';

export type DynamicLoadKind = 'dynamic-import' | 'dynamic-require' | 'generated-import';

export interface DynamicLoadSite {
  from: string;
  kind: DynamicLoadKind;
  expression: string;
  occurrence: number;
}

export interface SkillMirrorDrift {
  relativePath: string;
  agentsHash: string | null;
  claudeHash: string | null;
}

export interface ImportEdge {
  from: string;
  to: string;
  kind: ImportKind;
  symbols: string[];
}

export interface BaselineImportEdge {
  from: string;
  to: string;
  kind: ImportKind;
}

export interface ImportBaseline {
  version: 1;
  unmappedFiles: string[];
  violations: BaselineImportEdge[];
  unclassifiedEdges: BaselineImportEdge[];
  dynamicLoadSites: DynamicLoadSite[];
  skillMirrorDrift: SkillMirrorDrift[];
  featureMarkerCounts?: FeatureMarkerCount[];
  directConfigReads?: DirectConfigRead[];
  forbiddenFeatureImports?: ForbiddenFeatureImport[];
}

export interface ArchitectureSnapshot {
  productionFiles: string[];
  edges: ImportEdge[];
  dynamicLoadSites: DynamicLoadSite[];
  skillMirrorDrift: SkillMirrorDrift[];
  unparsedFiles: string[];
}

export interface ArchitectureIssue {
  code: string;
  message: string;
}

export interface ArchitectureEvaluation {
  issues: ArchitectureIssue[];
  mappedFiles: string[];
  unmappedFiles: string[];
  violations: BaselineImportEdge[];
  unclassifiedEdges: BaselineImportEdge[];
  dynamicLoadSites: DynamicLoadSite[];
  skillMirrorDrift: SkillMirrorDrift[];
  coreFeatureEdges: BaselineImportEdge[];
  featureMarkerCounts: FeatureMarkerCount[];
  directConfigReads: DirectConfigRead[];
  forbiddenFeatureImports: ForbiddenFeatureImport[];
  duplicateSources: DuplicateSourcePair[];
}

export const MCP_SUBPROCESS_ENTRY = 'container/agent-runner/src/shared/mcp-tools/index.ts';

export interface RunArchitectureCheckOptions {
  root: string;
  sourceView?: 'worktree' | 'index';
  baseRef?: string;
  changedFiles?: string[];
  rejectUnstagedCheckerChanges?: boolean;
}

const OWNERSHIP_PATH = 'architecture/ownership.json';
const BASELINE_PATH = 'architecture/import-baseline.json';
const HARNESS_LIMITS_PATH = 'architecture/harness-limits.json';
const TYPE_ONLY_KINDS: ReadonlySet<ImportKind> = new Set(['type', 'type-re-export', 'type-import-equals']);
const TYPESCRIPT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'] as const;
const COMMENT_CHECKED_EXTENSIONS = [...TYPESCRIPT_EXTENSIONS, '.js', '.jsx', '.mjs', '.cjs'] as const;
const IMPORT_KINDS: ImportKind[] = [
  'value',
  'type',
  'side-effect',
  're-export',
  'type-re-export',
  'dynamic-literal',
  'require-literal',
  'import-equals',
  'type-import-equals',
  'triple-slash-path',
];

function posixPath(value: string): string {
  return value.split(path.sep).join('/').replace(/^\.\//, '');
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b, 'en'));
}

function edgeIdentity(edge: BaselineImportEdge): string {
  return `${edge.from}\u0000${edge.to}\u0000${edge.kind}`;
}

function compareEdges(a: BaselineImportEdge, b: BaselineImportEdge): number {
  return edgeIdentity(a).localeCompare(edgeIdentity(b), 'en');
}

function dynamicLoadIdentity(site: DynamicLoadSite): string {
  return `${site.from}\u0000${site.kind}\u0000${site.expression}\u0000${String(site.occurrence).padStart(8, '0')}`;
}

function compareDynamicLoadSites(a: DynamicLoadSite, b: DynamicLoadSite): number {
  return dynamicLoadIdentity(a).localeCompare(dynamicLoadIdentity(b), 'en');
}

function skillMirrorIdentity(entry: SkillMirrorDrift): string {
  return `${entry.relativePath}\u0000${entry.agentsHash ?? '<missing>'}\u0000${entry.claudeHash ?? '<missing>'}`;
}

function compareSkillMirrorDrift(a: SkillMirrorDrift, b: SkillMirrorDrift): number {
  return skillMirrorIdentity(a).localeCompare(skillMirrorIdentity(b), 'en');
}

function withoutSymbols(edge: ImportEdge): BaselineImportEdge {
  return { from: edge.from, to: edge.to, kind: edge.kind };
}

function matchesSourceRoot(file: string): boolean {
  return PRODUCTION_TYPESCRIPT_ROOTS.some((root) => file.startsWith(root));
}

export function isProductionTypeScript(file: string): boolean {
  const normalized = posixPath(file);
  if (!matchesSourceRoot(normalized)) return false;
  if (!TYPESCRIPT_EXTENSIONS.some((extension) => normalized.endsWith(extension))) return false;
  if (/\.d\.(?:ts|mts|cts)$/.test(normalized)) return false;
  if (/(?:^|\/)(?:__tests__|__fixtures__)(?:\/|$)/.test(normalized)) return false;
  if (/\.(?:test|spec|bench)\.(?:ts|tsx|mts|cts)$/.test(normalized)) return false;
  return true;
}

function gitOutput(root: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function listProductionFiles(root: string, view: 'worktree' | 'index'): string[] {
  const args =
    view === 'index'
      ? ['ls-files', '--cached', '-z', '--', ...PRODUCTION_TYPESCRIPT_ROOTS]
      : ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...PRODUCTION_TYPESCRIPT_ROOTS];
  const deleted =
    view === 'worktree'
      ? new Set(
          gitOutput(root, ['ls-files', '--deleted', '-z', '--', ...PRODUCTION_TYPESCRIPT_ROOTS])
            .split('\0')
            .filter(Boolean)
            .map(posixPath),
        )
      : new Set<string>();
  return uniqueSorted(
    gitOutput(root, args)
      .split('\0')
      .filter(Boolean)
      .map(posixPath)
      .filter((file) => !deleted.has(file) && isProductionTypeScript(file)),
  );
}

function listTrackedFiles(root: string, view: 'worktree' | 'index'): string[] {
  const args =
    view === 'index'
      ? ['ls-files', '--cached', '-z']
      : ['ls-files', '--cached', '--others', '--exclude-standard', '-z'];
  const deleted =
    view === 'worktree'
      ? new Set(gitOutput(root, ['ls-files', '--deleted', '-z']).split('\0').filter(Boolean).map(posixPath))
      : new Set<string>();
  return uniqueSorted(
    gitOutput(root, args)
      .split('\0')
      .filter(Boolean)
      .map(posixPath)
      .filter((file) => !deleted.has(file)),
  );
}

function repositoryReader(root: string, view: 'worktree' | 'index'): (file: string) => string | null {
  if (view === 'worktree') return (file) => readRepositoryFile(root, file, 'worktree');
  const dirty = new Set(dirtyTrackedFiles(root));
  return (file) => (dirty.has(file) ? gitFile(root, '', file) : readRepositoryFile(root, file, 'worktree'));
}

function gitFile(root: string, ref: string, file: string): string | null {
  try {
    return execFileSync('git', ['show', `${ref}:${file}`], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function readRepositoryFile(root: string, file: string, view: 'worktree' | 'index'): string | null {
  if (view === 'index') return gitFile(root, '', file);
  try {
    return fs.readFileSync(path.join(root, file), 'utf8');
  } catch {
    return null;
  }
}

function skillMirrorDrift(root: string, view: 'worktree' | 'index'): SkillMirrorDrift[] {
  const roots = ['.agents/skills/', '.claude/skills/'] as const;
  const relativeFiles = roots.map((skillRoot) => {
    const args =
      view === 'index'
        ? ['ls-files', '--cached', '-z', '--', skillRoot]
        : ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', skillRoot];
    const deleted =
      view === 'worktree'
        ? new Set(gitOutput(root, ['ls-files', '--deleted', '-z', '--', skillRoot]).split('\0').filter(Boolean))
        : new Set<string>();
    return new Set(
      gitOutput(root, args)
        .split('\0')
        .filter(Boolean)
        .filter((file) => !deleted.has(file))
        .map((file) => posixPath(file).slice(skillRoot.length)),
    );
  });
  const drift: SkillMirrorDrift[] = [];
  for (const relativePath of uniqueSorted([...relativeFiles[0], ...relativeFiles[1]])) {
    const contents = roots.map((skillRoot) => readRepositoryFile(root, `${skillRoot}${relativePath}`, view));
    const hashes = contents.map((content) =>
      content === null ? null : createHash('sha256').update(content).digest('hex'),
    );
    if (hashes[0] === hashes[1]) continue;
    drift.push({ relativePath, agentsHash: hashes[0], claudeHash: hashes[1] });
  }
  return drift.sort(compareSkillMirrorDrift);
}

function dirtyTrackedFiles(root: string): string[] {
  const indexChanges = gitOutput(root, ['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean);
  const worktreeChanges = gitOutput(root, ['diff', '--name-only', '-z']).split('\0').filter(Boolean);
  return uniqueSorted([...indexChanges, ...worktreeChanges].map(posixPath));
}

function indexAbsentProductionTreeFiles(root: string): string[] {
  const indexed = new Set(
    gitOutput(root, ['ls-files', '--cached', '-z', '--', ...PRODUCTION_TYPESCRIPT_ROOTS])
      .split('\0')
      .filter(Boolean)
      .map(posixPath),
  );
  const visibleUntracked = gitOutput(root, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    ...PRODUCTION_TYPESCRIPT_ROOTS,
  ])
    .split('\0')
    .filter(Boolean);
  const ignoredUntracked = gitOutput(root, [
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '-z',
    '--',
    ...PRODUCTION_TYPESCRIPT_ROOTS,
  ])
    .split('\0')
    .filter(Boolean);
  return uniqueSorted([...visibleUntracked, ...ignoredUntracked].map(posixPath).filter((file) => !indexed.has(file)));
}

export function indexFileSystem(root: string): FileSystem {
  const overlay = new Map<string, string | null>();
  for (const file of dirtyTrackedFiles(root)) {
    overlay.set(path.resolve(root, file), gitFile(root, '', file));
  }
  for (const file of indexAbsentProductionTreeFiles(root)) {
    overlay.set(path.resolve(root, file), null);
  }

  function overlayChildren(directoryName: string): Map<string, 'file' | 'directory' | 'deleted'> {
    const result = new Map<string, 'file' | 'directory' | 'deleted'>();
    const prefix = `${path.resolve(directoryName)}${path.sep}`;
    for (const [file, content] of overlay) {
      if (!file.startsWith(prefix)) continue;
      const relative = file.slice(prefix.length);
      if (!relative) continue;
      const [first, ...rest] = relative.split(path.sep);
      if (rest.length > 0) result.set(first, 'directory');
      else result.set(first, content === null ? 'deleted' : 'file');
    }
    return result;
  }

  return {
    readFile(fileName) {
      const resolved = path.resolve(fileName);
      return overlay.has(resolved) ? overlay.get(resolved) : undefined;
    },
    fileExists(fileName) {
      const resolved = path.resolve(fileName);
      return overlay.has(resolved) ? overlay.get(resolved) !== null : undefined;
    },
    directoryExists(directoryName) {
      const resolved = path.resolve(directoryName);
      if ([...overlay.keys()].some((file) => file.startsWith(`${resolved}${path.sep}`) && overlay.get(file) !== null)) {
        return true;
      }
      return undefined;
    },
    getAccessibleEntries(directoryName) {
      const files = new Set<string>();
      const directories = new Set<string>();
      try {
        for (const entry of fs.readdirSync(directoryName, { withFileTypes: true })) {
          if (entry.isDirectory()) directories.add(entry.name);
          else files.add(entry.name);
        }
      } catch {}
      for (const [name, kind] of overlayChildren(directoryName)) {
        files.delete(name);
        directories.delete(name);
        if (kind === 'file') files.add(name);
        if (kind === 'directory') directories.add(name);
      }
      if (files.size === 0 && directories.size === 0) return undefined;
      return { files: uniqueSorted(files), directories: uniqueSorted(directories) };
    },
  };
}

function relativeNodePath(root: string, handle: NodeHandle): string | null {
  const sourceFile = handle.resolve()?.getSourceFile();
  if (!sourceFile) return null;
  const relative = posixPath(path.relative(root, sourceFile.fileName));
  return relative.startsWith('../') || path.isAbsolute(relative) ? null : relative;
}

function relativeModuleTarget(from: string, specifier: string, productionFiles: Set<string>): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  if (base.startsWith('../') || path.posix.isAbsolute(base)) return null;
  const extension = path.posix.extname(base);
  let candidates: string[];
  if (extension === '.js' || extension === '.jsx') {
    const stem = base.slice(0, -extension.length);
    candidates = [`${stem}.ts`, `${stem}.tsx`];
  } else if (extension === '.mjs') {
    candidates = [`${base.slice(0, -4)}.mts`];
  } else if (extension === '.cjs') {
    candidates = [`${base.slice(0, -4)}.cts`];
  } else if (TYPESCRIPT_EXTENSIONS.includes(extension as (typeof TYPESCRIPT_EXTENSIONS)[number])) {
    candidates = [base];
  } else if (extension === '') {
    candidates = [
      ...TYPESCRIPT_EXTENSIONS.map((candidate) => `${base}${candidate}`),
      ...TYPESCRIPT_EXTENSIONS.map((candidate) => `${base}/index${candidate}`),
    ];
  } else {
    candidates = [];
  }
  return candidates.find((candidate) => productionFiles.has(candidate)) ?? null;
}

function resolveModule(
  project: Project,
  root: string,
  from: string,
  moduleSpecifier: StringLiteralLikeNode,
  productionFiles: Set<string>,
): string | null {
  const symbol = project.checker.getSymbolAtLocation(moduleSpecifier);
  if (symbol) {
    for (const declaration of symbol.declarations) {
      const relative = relativeNodePath(root, declaration);
      if (relative && productionFiles.has(relative)) return relative;
    }
  }
  return relativeModuleTarget(from, moduleSpecifier.text, productionFiles);
}

function importSymbols(node: Node): string[] {
  if (isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause) return [];
    const symbols: string[] = [];
    if (clause.name) symbols.push('default');
    const bindings = clause.namedBindings;
    if (bindings && isNamedImports(bindings)) {
      for (const element of bindings.elements) symbols.push(element.propertyName?.text ?? element.name.text);
    } else if (bindings) {
      symbols.push('*');
    }
    return uniqueSorted(symbols);
  }
  if (isExportDeclaration(node)) {
    if (!node.exportClause) return ['*'];
    if (isNamedExports(node.exportClause)) {
      return uniqueSorted(node.exportClause.elements.map((element) => element.propertyName?.text ?? element.name.text));
    }
    return ['*'];
  }
  return [];
}

function importDeclarationKind(node: Node): ImportKind {
  if (!isImportDeclaration(node)) throw new Error('Expected import declaration');
  if (!node.importClause) return 'side-effect';
  if (node.importClause.phaseModifier === SyntaxKind.TypeKeyword) return 'type';
  const bindings = node.importClause.namedBindings;
  if (
    !node.importClause.name &&
    bindings &&
    isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  ) {
    return 'type';
  }
  return 'value';
}

function exportDeclarationKind(node: Node): ImportKind {
  if (!isExportDeclaration(node)) throw new Error('Expected export declaration');
  if (node.isTypeOnly) return 'type-re-export';
  if (
    node.exportClause &&
    isNamedExports(node.exportClause) &&
    node.exportClause.elements.length > 0 &&
    node.exportClause.elements.every((element) => element.isTypeOnly)
  ) {
    return 'type-re-export';
  }
  return 're-export';
}

function stringLiteralFromImportType(node: Node): StringLiteral | null {
  if (!isImportTypeNode(node) || !isLiteralTypeNode(node.argument)) return null;
  return isStringLiteral(node.argument.literal) ? node.argument.literal : null;
}

function collectFileEdges(
  project: Project,
  root: string,
  file: string,
  productionFiles: Set<string>,
): { edges: ImportEdge[]; dynamicLoadSites: DynamicLoadSite[] } {
  const sourceFile = project.program.getSourceFile(path.join(root, file)) ?? project.program.getSourceFile(file);
  if (!sourceFile) return { edges: [], dynamicLoadSites: [] };
  const edges: ImportEdge[] = [];
  const dynamicLoadSites: DynamicLoadSite[] = [];
  const dynamicOccurrences = new Map<string, number>();

  const add = (moduleSpecifier: StringLiteralLikeNode, kind: ImportKind, symbols: string[] = []): void => {
    const target = resolveModule(project, root, file, moduleSpecifier, productionFiles);
    if (!target || !isProductionTypeScript(target)) return;
    edges.push({ from: file, to: target, kind, symbols: uniqueSorted(symbols) });
  };

  const addDynamicSite = (node: Node, kind: DynamicLoadKind): void => {
    const expression = node.getText(sourceFile).trim().replace(/\s+/g, ' ');
    const occurrenceKey = `${kind}\u0000${expression}`;
    const occurrence = (dynamicOccurrences.get(occurrenceKey) ?? 0) + 1;
    dynamicOccurrences.set(occurrenceKey, occurrence);
    dynamicLoadSites.push({ from: file, kind, expression, occurrence });
  };

  for (const reference of sourceFile.referencedFiles) {
    const target = relativeModuleTarget(file, reference.fileName, productionFiles);
    if (target) edges.push({ from: file, to: target, kind: 'triple-slash-path', symbols: [] });
  }

  const visit = (node: Node): void => {
    if (isImportDeclaration(node) && isStringLiteral(node.moduleSpecifier)) {
      add(node.moduleSpecifier, importDeclarationKind(node), importSymbols(node));
    } else if (
      isImportEqualsDeclaration(node) &&
      isExternalModuleReference(node.moduleReference) &&
      isStringLiteralLikeNode(node.moduleReference.expression)
    ) {
      add(node.moduleReference.expression, node.isTypeOnly ? 'type-import-equals' : 'import-equals', ['*']);
    } else if (isExportDeclaration(node) && node.moduleSpecifier && isStringLiteral(node.moduleSpecifier)) {
      add(node.moduleSpecifier, exportDeclarationKind(node), importSymbols(node));
    } else if (isCallExpression(node) && isImportExpression(node.expression)) {
      if (node.arguments.length >= 1 && isStringLiteralLikeNode(node.arguments[0])) {
        add(node.arguments[0], 'dynamic-literal');
      } else {
        addDynamicSite(node.arguments[0] ?? node, 'dynamic-import');
      }
    } else if (isCallExpression(node) && isIdentifier(node.expression) && node.expression.text === 'require') {
      if (node.arguments.length >= 1 && isStringLiteralLikeNode(node.arguments[0])) {
        add(node.arguments[0], 'require-literal', ['*']);
      } else {
        addDynamicSite(node.arguments[0] ?? node, 'dynamic-require');
      }
    } else if (
      isNewExpression(node) &&
      isIdentifier(node.expression) &&
      node.expression.text === 'Function' &&
      node.arguments?.some((argument) => isStringLiteral(argument) && /\bimport\s*\(/.test(argument.text))
    ) {
      addDynamicSite(node, 'generated-import');
    } else {
      const literal = stringLiteralFromImportType(node);
      if (literal) add(literal, 'type');
    }
    node.forEachChild(visit);
  };
  sourceFile.forEachChild(visit);
  return { edges, dynamicLoadSites };
}

export function buildArchitectureSnapshot(
  rootInput: string,
  view: 'worktree' | 'index' = 'worktree',
): ArchitectureSnapshot {
  const root = repoRoot(rootInput);
  const productionFiles = listProductionFiles(root, view);
  const api = new API({ cwd: root, fs: view === 'index' ? indexFileSystem(root) : undefined });
  try {
    const snapshot = api.updateSnapshot({
      openProjects: ARCHITECTURE_TSCONFIGS.map((config) => path.join(root, config)),
      openFiles: productionFiles.map((file) => path.join(root, file)),
    });
    const edges = new Map<string, ImportEdge>();
    const dynamicLoadSites = new Map<string, DynamicLoadSite>();
    const unparsedFiles: string[] = [];
    const productionFileSet = new Set(productionFiles);
    for (const file of productionFiles) {
      const project = snapshot.getDefaultProjectForFile(path.join(root, file));
      if (!project) {
        unparsedFiles.push(file);
        continue;
      }
      const collected = collectFileEdges(project, root, file, productionFileSet);
      for (const edge of collected.edges) {
        const id = edgeIdentity(edge);
        const prior = edges.get(id);
        if (prior) prior.symbols = uniqueSorted([...prior.symbols, ...edge.symbols]);
        else edges.set(id, edge);
      }
      for (const site of collected.dynamicLoadSites) dynamicLoadSites.set(dynamicLoadIdentity(site), site);
    }
    return {
      productionFiles,
      edges: [...edges.values()].sort(compareEdges),
      dynamicLoadSites: [...dynamicLoadSites.values()].sort(compareDynamicLoadSites),
      skillMirrorDrift: skillMirrorDrift(root, view),
      unparsedFiles: uniqueSorted(unparsedFiles),
    };
  } finally {
    api.close();
  }
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${label} must be an array of strings`);
  }
  return uniqueSorted(value);
}

export function parseBaseline(raw: string): ImportBaseline {
  const value = JSON.parse(raw) as Record<string, unknown>;
  if (value.version !== 1) throw new Error('architecture import baseline version must be 1');
  const unmappedFiles = requireStringArray(value.unmappedFiles, 'import-baseline.unmappedFiles');
  const parseEdges = (field: 'violations' | 'unclassifiedEdges'): BaselineImportEdge[] => {
    const entries = value[field];
    if (!Array.isArray(entries)) throw new Error(`import-baseline.${field} must be an array`);
    const parsed = entries.map((item, index): BaselineImportEdge => {
      const row = item as Record<string, unknown>;
      if (typeof row.from !== 'string' || typeof row.to !== 'string' || typeof row.kind !== 'string') {
        throw new Error(`import-baseline.${field}[${index}] is invalid`);
      }
      if (!IMPORT_KINDS.includes(row.kind as ImportKind)) {
        throw new Error(`import-baseline.${field}[${index}].kind is invalid`);
      }
      return { from: row.from, to: row.to, kind: row.kind as ImportKind };
    });
    parsed.sort(compareEdges);
    if (new Set(parsed.map(edgeIdentity)).size !== parsed.length) {
      throw new Error(`import-baseline.${field} contains duplicate edges`);
    }
    return parsed;
  };
  if (!Array.isArray(value.dynamicLoadSites)) throw new Error('import-baseline.dynamicLoadSites must be an array');
  const dynamicLoadSites = value.dynamicLoadSites.map((item, index): DynamicLoadSite => {
    const row = item as Record<string, unknown>;
    if (
      typeof row.from !== 'string' ||
      !['dynamic-import', 'dynamic-require', 'generated-import'].includes(String(row.kind)) ||
      typeof row.expression !== 'string' ||
      typeof row.occurrence !== 'number' ||
      !Number.isSafeInteger(row.occurrence) ||
      row.occurrence < 1
    ) {
      throw new Error(`import-baseline.dynamicLoadSites[${index}] is invalid`);
    }
    return {
      from: row.from,
      kind: row.kind as DynamicLoadKind,
      expression: row.expression,
      occurrence: row.occurrence,
    };
  });
  dynamicLoadSites.sort(compareDynamicLoadSites);
  if (new Set(dynamicLoadSites.map(dynamicLoadIdentity)).size !== dynamicLoadSites.length) {
    throw new Error('import-baseline.dynamicLoadSites contains duplicate sites');
  }
  if (!Array.isArray(value.skillMirrorDrift)) throw new Error('import-baseline.skillMirrorDrift must be an array');
  const skillMirrorDriftEntries = value.skillMirrorDrift.map((item, index): SkillMirrorDrift => {
    const row = item as Record<string, unknown>;
    if (
      typeof row.relativePath !== 'string' ||
      (row.agentsHash !== null && typeof row.agentsHash !== 'string') ||
      (row.claudeHash !== null && typeof row.claudeHash !== 'string')
    ) {
      throw new Error(`import-baseline.skillMirrorDrift[${index}] is invalid`);
    }
    return {
      relativePath: row.relativePath,
      agentsHash: row.agentsHash,
      claudeHash: row.claudeHash,
    } as SkillMirrorDrift;
  });
  skillMirrorDriftEntries.sort(compareSkillMirrorDrift);
  if (new Set(skillMirrorDriftEntries.map(skillMirrorIdentity)).size !== skillMirrorDriftEntries.length) {
    throw new Error('import-baseline.skillMirrorDrift contains duplicate entries');
  }
  return {
    version: 1,
    unmappedFiles,
    violations: parseEdges('violations'),
    unclassifiedEdges: parseEdges('unclassifiedEdges'),
    dynamicLoadSites,
    skillMirrorDrift: skillMirrorDriftEntries,
    ...(value.featureMarkerCounts === undefined
      ? {}
      : {
          featureMarkerCounts: parseFeatureMarkerCounts(
            value.featureMarkerCounts,
            'import-baseline.featureMarkerCounts',
          ),
        }),
    ...(value.directConfigReads === undefined
      ? {}
      : { directConfigReads: parseDirectConfigReads(value.directConfigReads, 'import-baseline.directConfigReads') }),
    ...(value.forbiddenFeatureImports === undefined
      ? {}
      : {
          forbiddenFeatureImports: parseForbiddenFeatureImports(
            value.forbiddenFeatureImports,
            'import-baseline.forbiddenFeatureImports',
          ),
        }),
  };
}

function sharedInterfaceAllows(edge: ImportEdge, fromComponent: string, ownership: OwnershipConfig): boolean {
  if (edge.symbols.length === 0 || edge.symbols.includes('*')) return false;
  const matching = ownership.sharedInterfaces.filter(
    (entry) =>
      entry.file === edge.to &&
      entry.allowedConsumers.includes(fromComponent) &&
      edge.symbols.every((symbol) => entry.symbols.includes(symbol)),
  );
  return matching.length > 0;
}

function issue(code: string, message: string): ArchitectureIssue {
  return { code, message };
}

function reachableFiles(entry: string, edges: readonly ImportEdge[]): string[] {
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    const targets = outgoing.get(edge.from) ?? [];
    targets.push(edge.to);
    outgoing.set(edge.from, targets);
  }
  const reachable = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const target of outgoing.get(current) ?? []) {
      if (reachable.has(target)) continue;
      reachable.add(target);
      queue.push(target);
    }
  }
  return uniqueSorted(reachable);
}

const MCP_PARENT_ONLY_MARKER = '@mcp-parent-only';

export function evaluateMcpCrossProcessContracts(
  snapshot: ArchitectureSnapshot,
  fileText: (file: string) => string | null,
): ArchitectureIssue[] {
  if (!snapshot.productionFiles.includes(MCP_SUBPROCESS_ENTRY)) return [];
  const issues: ArchitectureIssue[] = [];
  for (const file of reachableFiles(MCP_SUBPROCESS_ENTRY, snapshot.edges)) {
    const source = fileText(file);
    if (source === null) {
      issues.push(issue('mcp-cross-process-source-unreadable', `cannot read MCP subprocess dependency: ${file}`));
      continue;
    }
    if (source.includes(MCP_PARENT_ONLY_MARKER)) {
      issues.push(
        issue(
          'mcp-cross-process-parent-only-context',
          `MCP subprocess dependency reaches parent-only context: ${file}; use an outbound.db cross-process channel instead`,
        ),
      );
    }
  }
  return issues;
}

function setDifference(left: Iterable<string>, right: Set<string>): string[] {
  return uniqueSorted([...left].filter((value) => !right.has(value)));
}

export function evaluateArchitecture(args: {
  snapshot: ArchitectureSnapshot;
  ownership: OwnershipConfig;
  baseline: ImportBaseline;
  baseBaseline?: ImportBaseline | null;
  baseOwnership?: OwnershipConfig | null;
  changedFiles?: string[];
  fileExists?: (file: string) => boolean;
  fileText?: (file: string) => string | null;
  commentOnlyFiles?: string[];
  limits?: HarnessLimits | null;
  baseLimits?: HarnessLimits | null;
  trackedFiles?: string[];
}): ArchitectureEvaluation {
  const { snapshot, ownership, baseline } = args;
  const issues: ArchitectureIssue[] = [];
  const changedFiles = new Set((args.changedFiles ?? []).map(posixPath));
  const componentIds = ownership.components.map((component) => component.id);
  if (args.fileText) issues.push(...evaluateMcpCrossProcessContracts(snapshot, args.fileText));
  if (args.fileText) issues.push(...evaluatePanelContract(snapshot.productionFiles, args.fileText));
  if (new Set(componentIds).size !== componentIds.length)
    issues.push(issue('duplicate-component', 'component ids must be unique'));
  const componentIdSet = new Set(componentIds);
  const interfaceIds = ownership.sharedInterfaces.map((entry) => entry.id);
  if (new Set(interfaceIds).size !== interfaceIds.length)
    issues.push(issue('duplicate-interface', 'shared interface ids must be unique'));

  for (const component of ownership.components) {
    for (const dependency of component.mayImport) {
      if (!componentIdSet.has(dependency)) {
        issues.push(
          issue('unknown-component-dependency', `${component.id} mayImport references unknown component ${dependency}`),
        );
      }
    }
    if (args.fileExists && !args.fileExists(component.spec)) {
      issues.push(issue('missing-spec', `${component.id} spec does not exist: ${component.spec}`));
    }
  }

  const componentById = new Map(ownership.components.map((component) => [component.id, component]));
  for (const component of ownership.components) {
    if (component.layer === null) {
      issues.push(
        issue('missing-component-layer', `${component.id} needs a layer: core, feature, shared or entrypoint`),
      );
    }
    if (component.layer === 'entrypoint' && component.directories.length > 0) {
      issues.push(
        issue('entrypoint-directory', `entrypoint component ${component.id} must list files, not directories`),
      );
    }
    if (component.layer !== 'core') continue;
    for (const dependency of component.mayImport) {
      if (componentById.get(dependency)?.layer === 'feature') {
        issues.push(
          issue(
            'core-may-import-feature',
            `core component ${component.id} may not list feature component ${dependency} in mayImport`,
          ),
        );
      }
    }
  }

  const mappedFiles: string[] = [];
  const unmappedFiles: string[] = [];
  const ownerByFile = new Map<string, OwnershipComponent>();
  for (const file of snapshot.productionFiles) {
    const owners = matchingComponents(file, ownership);
    if (owners.length === 0) unmappedFiles.push(file);
    else if (owners.length > 1) {
      issues.push(
        issue(
          'overlapping-ownership',
          `${file} matches components ${owners
            .map((owner) => owner.id)
            .sort()
            .join(', ')}`,
        ),
      );
    } else {
      mappedFiles.push(file);
      ownerByFile.set(file, owners[0]);
    }
  }
  for (const file of snapshot.unparsedFiles)
    issues.push(issue('unparsed-production-file', `TypeScript project did not parse ${file}`));

  for (const entry of ownership.sharedInterfaces) {
    if (!componentIdSet.has(entry.owner))
      issues.push(issue('unknown-interface-owner', `${entry.id} owner is unknown: ${entry.owner}`));
    for (const consumer of entry.allowedConsumers) {
      if (!componentIdSet.has(consumer)) {
        issues.push(issue('unknown-interface-consumer', `${entry.id} consumer is unknown: ${consumer}`));
      }
    }
    if (entry.symbols.length === 0)
      issues.push(issue('empty-interface', `${entry.id} must name at least one exported symbol`));
    if (ownerByFile.get(entry.file)?.id !== entry.owner) {
      issues.push(issue('interface-owner-mismatch', `${entry.id} file ${entry.file} is not owned by ${entry.owner}`));
    }
    if (args.fileExists && !args.fileExists(entry.spec))
      issues.push(issue('missing-spec', `${entry.id} spec does not exist: ${entry.spec}`));
  }

  const violations = new Map<string, BaselineImportEdge>();
  const coreFeatureEdges = new Map<string, BaselineImportEdge>();
  const unclassifiedEdges = new Map<string, BaselineImportEdge>();
  const interfaceConsumers = new Map<string, Set<string>>();
  for (const entry of ownership.sharedInterfaces) interfaceConsumers.set(entry.id, new Set());
  for (const edge of snapshot.edges) {
    const fromOwner = ownerByFile.get(edge.from);
    const toOwner = ownerByFile.get(edge.to);
    if (!fromOwner || !toOwner) {
      unclassifiedEdges.set(edgeIdentity(edge), withoutSymbols(edge));
      continue;
    }
    if (toOwner.layer === 'entrypoint' && edge.from !== edge.to) {
      issues.push(issue('entrypoint-imported', `${edge.from} imports process entrypoint ${edge.to} [${edge.kind}]`));
    }
    if (fromOwner.id === toOwner.id) continue;
    for (const entry of ownership.sharedInterfaces) {
      if (entry.file === edge.to && edge.symbols.some((symbol) => entry.symbols.includes(symbol))) {
        interfaceConsumers.get(entry.id)?.add(fromOwner.id);
      }
    }
    const coreToFeature = fromOwner.layer === 'core' && toOwner.layer === 'feature';
    if (coreToFeature) {
      coreFeatureEdges.set(edgeIdentity(edge), withoutSymbols(edge));
    } else {
      if (fromOwner.mayImport.includes(toOwner.id)) continue;
      if (sharedInterfaceAllows(edge, fromOwner.id, ownership)) continue;
    }
    violations.set(edgeIdentity(edge), withoutSymbols(edge));
  }

  for (const entry of ownership.sharedInterfaces) {
    const actual = interfaceConsumers.get(entry.id) ?? new Set<string>();
    const allowed = new Set(entry.allowedConsumers);
    for (const consumer of setDifference(actual, allowed)) {
      issues.push(issue('unapproved-interface-consumer', `${entry.id} has unapproved consumer ${consumer}`));
    }
    for (const stale of setDifference(allowed, actual)) {
      issues.push(
        issue('stale-interface-consumer', `${entry.id} declares consumer ${stale}, but no matching symbol is imported`),
      );
    }
  }

  const actualUnmapped = new Set(unmappedFiles);
  const baselineUnmapped = new Set(baseline.unmappedFiles);
  for (const file of setDifference(actualUnmapped, baselineUnmapped)) {
    issues.push(issue('new-unmapped-file', `new production source has no owner: ${file}`));
  }
  for (const file of setDifference(baselineUnmapped, actualUnmapped)) {
    issues.push(issue('stale-unmapped-baseline', `remove resolved path from unmapped baseline: ${file}`));
  }

  const actualViolationIds = new Set(violations.keys());
  const baselineViolationIds = new Set(baseline.violations.map(edgeIdentity));
  for (const id of setDifference(actualViolationIds, baselineViolationIds)) {
    const edge = violations.get(id)!;
    issues.push(issue('new-reverse-import', `${edge.from} -> ${edge.to} [${edge.kind}]`));
  }
  for (const id of setDifference(baselineViolationIds, actualViolationIds)) {
    const edge = baseline.violations.find((candidate) => edgeIdentity(candidate) === id)!;
    issues.push(
      issue('stale-import-baseline', `remove resolved edge from baseline: ${edge.from} -> ${edge.to} [${edge.kind}]`),
    );
  }

  const actualUnclassifiedIds = new Set(unclassifiedEdges.keys());
  const baselineUnclassifiedIds = new Set(baseline.unclassifiedEdges.map(edgeIdentity));
  for (const id of setDifference(actualUnclassifiedIds, baselineUnclassifiedIds)) {
    const edge = unclassifiedEdges.get(id)!;
    issues.push(issue('new-unclassified-edge', `${edge.from} -> ${edge.to} [${edge.kind}]`));
  }
  for (const id of setDifference(baselineUnclassifiedIds, actualUnclassifiedIds)) {
    const edge = baseline.unclassifiedEdges.find((candidate) => edgeIdentity(candidate) === id)!;
    issues.push(
      issue(
        'stale-unclassified-baseline',
        `remove resolved edge from baseline: ${edge.from} -> ${edge.to} [${edge.kind}]`,
      ),
    );
  }

  const actualDynamicSites = new Map(snapshot.dynamicLoadSites.map((site) => [dynamicLoadIdentity(site), site]));
  const baselineDynamicIds = new Set(baseline.dynamicLoadSites.map(dynamicLoadIdentity));
  for (const id of setDifference(actualDynamicSites.keys(), baselineDynamicIds)) {
    const site = actualDynamicSites.get(id)!;
    issues.push(
      issue(
        'new-dynamic-load-site',
        `${site.from} ${site.kind} ${JSON.stringify(site.expression)} occurrence ${site.occurrence}`,
      ),
    );
  }
  const actualDynamicIds = new Set(actualDynamicSites.keys());
  for (const id of setDifference(baselineDynamicIds, actualDynamicIds)) {
    const site = baseline.dynamicLoadSites.find((candidate) => dynamicLoadIdentity(candidate) === id)!;
    issues.push(
      issue(
        'stale-dynamic-load-baseline',
        `remove resolved site from baseline: ${site.from} ${site.kind} ${JSON.stringify(site.expression)} occurrence ${site.occurrence}`,
      ),
    );
  }

  const actualMirrorDrift = new Map(snapshot.skillMirrorDrift.map((entry) => [skillMirrorIdentity(entry), entry]));
  const baselineMirrorIds = new Set(baseline.skillMirrorDrift.map(skillMirrorIdentity));
  for (const id of setDifference(actualMirrorDrift.keys(), baselineMirrorIds)) {
    const entry = actualMirrorDrift.get(id)!;
    issues.push(issue('new-skill-mirror-drift', `skill mirror drift changed or appeared: ${entry.relativePath}`));
  }
  const actualMirrorIds = new Set(actualMirrorDrift.keys());
  for (const id of setDifference(baselineMirrorIds, actualMirrorIds)) {
    const entry = baseline.skillMirrorDrift.find((candidate) => skillMirrorIdentity(candidate) === id)!;
    issues.push(issue('stale-skill-mirror-baseline', `remove resolved skill mirror drift: ${entry.relativePath}`));
  }

  if (args.baseBaseline) {
    const baseUnmapped = new Set(args.baseBaseline.unmappedFiles);
    for (const file of setDifference(baseline.unmappedFiles, baseUnmapped)) {
      issues.push(issue('unmapped-baseline-growth', `unmapped baseline may not grow: ${file}`));
    }
    const baseViolations = new Set(args.baseBaseline.violations.map(edgeIdentity));
    for (const id of setDifference(baselineViolationIds, baseViolations)) {
      if (tightenedFromBaseAllowance(id, snapshot, args.baseOwnership ?? null, changedFiles)) continue;
      const edge = baseline.violations.find((candidate) => edgeIdentity(candidate) === id)!;
      issues.push(
        issue('import-baseline-growth', `import baseline may not grow: ${edge.from} -> ${edge.to} [${edge.kind}]`),
      );
    }
    const baseUnclassified = new Set(args.baseBaseline.unclassifiedEdges.map(edgeIdentity));
    for (const id of setDifference(baselineUnclassifiedIds, baseUnclassified)) {
      const edge = baseline.unclassifiedEdges.find((candidate) => edgeIdentity(candidate) === id)!;
      issues.push(
        issue(
          'unclassified-baseline-growth',
          `unclassified edge baseline may not grow: ${edge.from} -> ${edge.to} [${edge.kind}]`,
        ),
      );
    }
    const baseDynamicSites = new Set(args.baseBaseline.dynamicLoadSites.map(dynamicLoadIdentity));
    for (const id of setDifference(baselineDynamicIds, baseDynamicSites)) {
      const site = baseline.dynamicLoadSites.find((candidate) => dynamicLoadIdentity(candidate) === id)!;
      issues.push(
        issue(
          'dynamic-load-baseline-growth',
          `dynamic load baseline may not grow: ${site.from} ${site.kind} ${JSON.stringify(site.expression)} occurrence ${site.occurrence}`,
        ),
      );
    }
    const baseMirrorDrift = new Set(args.baseBaseline.skillMirrorDrift.map(skillMirrorIdentity));
    for (const id of setDifference(baselineMirrorIds, baseMirrorDrift)) {
      const entry = baseline.skillMirrorDrift.find((candidate) => skillMirrorIdentity(candidate) === id)!;
      issues.push(
        issue('skill-mirror-baseline-growth', `skill mirror drift baseline may not grow: ${entry.relativePath}`),
      );
    }
  }

  const commentOnlyFiles = new Set((args.commentOnlyFiles ?? []).map(posixPath));
  const designChangedFiles = new Set([...changedFiles].filter((file) => !commentOnlyFiles.has(file)));
  for (const component of ownership.components) {
    const designChanged = component.designSensitive.some((entry) =>
      entry.endsWith('/')
        ? [...designChangedFiles].some((file) => file.startsWith(entry))
        : designChangedFiles.has(entry),
    );
    if (designChanged && !changedFiles.has(component.spec)) {
      issues.push(issue('wrong-spec', `${component.id} changed without its authoritative spec ${component.spec}`));
    }
  }

  if (args.baseOwnership !== undefined) {
    const baseInterfaces = new Map((args.baseOwnership?.sharedInterfaces ?? []).map((entry) => [entry.id, entry]));
    for (const entry of ownership.sharedInterfaces) {
      const prior = baseInterfaces.get(entry.id);
      const newConsumers = setDifference(entry.allowedConsumers, new Set(prior?.allowedConsumers ?? []));
      if ((!prior || newConsumers.length > 0) && !changedFiles.has(entry.spec)) {
        issues.push(
          issue(
            'interface-consumer-without-spec',
            !prior
              ? `${entry.id} is new and must change its authoritative spec ${entry.spec}`
              : `${entry.id} adds consumers ${newConsumers.join(', ')} without changing ${entry.spec}`,
          ),
        );
      }
    }
  }

  let featureMarkerCounts: FeatureMarkerCount[] = [];
  let directConfigReads: DirectConfigRead[] = [];
  let forbiddenFeatureImports: ForbiddenFeatureImport[] = [];
  if (args.limits) {
    forbiddenFeatureImports = measureForbiddenFeatureImports(
      args.limits,
      snapshot.edges,
      (file) => ownerByFile.get(file)?.layer === 'feature',
    );
    issues.push(
      ...evaluateForbiddenFeatureImports({
        limits: args.limits,
        baseLimits: args.baseLimits ?? null,
        actual: forbiddenFeatureImports,
        baseline: baseline.forbiddenFeatureImports ?? [],
        base: args.baseBaseline?.forbiddenFeatureImports ?? null,
      }),
    );
  }
  if (args.limits && args.fileText) {
    const fileText = args.fileText;
    featureMarkerCounts = measureFeatureMarkers(args.limits, fileText).counts;
    directConfigReads = measureDirectConfigReads(args.limits, snapshot, ownerByFile, fileText);
    issues.push(
      ...evaluateHarnessLimits({
        limits: args.limits,
        baseLimits: args.baseLimits ?? null,
        fileText,
        fileExists: args.fileExists ?? ((file) => fileText(file) !== null),
        featureMarkerCounts,
        directConfigReads,
        baselineFeatureMarkerCounts: baseline.featureMarkerCounts ?? [],
        baselineDirectConfigReads: baseline.directConfigReads ?? [],
        baseFeatureMarkerCounts: args.baseBaseline?.featureMarkerCounts ?? null,
        baseDirectConfigReads: args.baseBaseline?.directConfigReads ?? null,
      }),
    );
  }

  let duplicateSources: DuplicateSourcePair[] = [];
  if (args.trackedFiles && args.fileText) {
    const copies = evaluateSourceCopies(args.trackedFiles.map(posixPath), args.fileText);
    issues.push(...copies.issues);
    duplicateSources = copies.duplicates;
  }

  const sortedIssues = [...issues].sort((a, b) =>
    `${a.code}\u0000${a.message}`.localeCompare(`${b.code}\u0000${b.message}`, 'en'),
  );
  return {
    issues: sortedIssues,
    mappedFiles: uniqueSorted(mappedFiles),
    unmappedFiles: uniqueSorted(unmappedFiles),
    violations: [...violations.values()].sort(compareEdges),
    unclassifiedEdges: [...unclassifiedEdges.values()].sort(compareEdges),
    dynamicLoadSites: [...actualDynamicSites.values()].sort(compareDynamicLoadSites),
    skillMirrorDrift: [...actualMirrorDrift.values()].sort(compareSkillMirrorDrift),
    coreFeatureEdges: [...coreFeatureEdges.values()].sort(compareEdges),
    featureMarkerCounts,
    directConfigReads,
    forbiddenFeatureImports,
    duplicateSources,
  };
}

function tightenedFromBaseAllowance(
  id: string,
  snapshot: ArchitectureSnapshot,
  baseOwnership: OwnershipConfig | null,
  changedFiles: Set<string>,
): boolean {
  if (!baseOwnership) return false;
  const edges = snapshot.edges.filter((edge) => edgeIdentity(edge) === id);
  if (edges.length === 0 || changedFiles.has(edges[0].from)) return false;
  const fromOwners = matchingComponents(edges[0].from, baseOwnership);
  const toOwners = matchingComponents(edges[0].to, baseOwnership);
  if (fromOwners.length !== 1 || toOwners.length !== 1) return false;
  const [fromOwner, toOwner] = [fromOwners[0], toOwners[0]];
  if (fromOwner.id === toOwner.id || fromOwner.mayImport.includes(toOwner.id)) return true;
  return edges.every((edge) => sharedInterfaceAllows(edge, fromOwner.id, baseOwnership));
}

function measureDirectConfigReads(
  limits: HarnessLimits,
  snapshot: ArchitectureSnapshot,
  ownerByFile: Map<string, OwnershipComponent>,
  fileText: (file: string) => string | null,
): DirectConfigRead[] {
  const inScope = (file: string): boolean =>
    ownerByFile.get(file)?.layer === 'feature' && limits.directConfig.roots.some((root) => file.startsWith(root));
  const reads = new Map<string, DirectConfigRead>();
  for (const file of snapshot.productionFiles) {
    if (!inScope(file)) continue;
    const text = fileText(file);
    const count = text === null ? 0 : processEnvLineCount(text);
    if (count > 0) reads.set(`${file}\u0000${PROCESS_ENV_VIA}`, { from: file, via: PROCESS_ENV_VIA, count });
  }
  for (const edge of snapshot.edges) {
    if (!inScope(edge.from) || TYPE_ONLY_KINDS.has(edge.kind)) continue;
    if (!isConfigSource(edge.to, limits.directConfig.sources)) continue;
    if (ownerByFile.get(edge.to)?.id === ownerByFile.get(edge.from)?.id) continue;
    reads.set(`${edge.from}\u0000${edge.to}`, { from: edge.from, via: edge.to, count: 1 });
  }
  return [...reads.values()].sort(compareDirectConfigReads);
}

function parsesCleanly(file: string, text: string): boolean {
  return (legacyTs.transpileModule(text, { fileName: file, reportDiagnostics: true }).diagnostics ?? []).length === 0;
}

export function commentOnlyChange(file: string, baseText: string, headText: string): boolean {
  if (!COMMENT_CHECKED_EXTENSIONS.some((extension) => file.endsWith(extension))) return false;
  if (/\.d\.[mc]?ts$/.test(file)) return false;
  if (!parsesCleanly(file, baseText) || !parsesCleanly(file, headText)) return false;
  return codeShape(baseText, file) === codeShape(headText, file);
}

function commentOnlyFilesAgainst(
  root: string,
  baseRef: string,
  view: 'worktree' | 'index',
  changedFiles: string[],
): string[] {
  return changedFiles.filter((file) => {
    if (!COMMENT_CHECKED_EXTENSIONS.some((extension) => file.endsWith(extension))) return false;
    const baseText = gitFile(root, baseRef, file);
    const headText = readRepositoryFile(root, file, view);
    return baseText !== null && headText !== null && commentOnlyChange(file, baseText, headText);
  });
}

export function baseRenameTranslator(
  renames: ReadonlyMap<string, string>,
  baseFiles: readonly string[],
): (value: string) => string {
  const dirCache = new Map<string, string>();
  const translateDir = (dir: string): string => {
    const cached = dirCache.get(dir);
    if (cached !== undefined) return cached;
    const held = baseFiles.filter((file) => file.startsWith(dir));
    const moved = held.map((file) => renames.get(file) ?? file);
    let result = dir;
    if (held.length > 0 && moved.some((file, index) => file !== held[index])) {
      const suffixes = new Set(
        moved.map((file, index) => file.slice(0, file.length - (held[index].length - dir.length))),
      );
      const consistent = moved.every((file, index) => file.endsWith(held[index].slice(dir.length)));
      if (consistent && suffixes.size === 1) result = [...suffixes][0];
    }
    dirCache.set(dir, result);
    return result;
  };
  return (value) => {
    const hash = value.indexOf('#');
    const pathPart = hash === -1 ? value : value.slice(0, hash);
    const rest = hash === -1 ? '' : value.slice(hash);
    if (renames.has(pathPart)) return renames.get(pathPart)! + rest;
    if (pathPart.endsWith('/')) return translateDir(pathPart) + rest;
    return value;
  };
}

function translateJsonPaths(raw: string | null, translate: (value: string) => string): string | null {
  if (raw === null) return null;
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return translate(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [translate(key), walk(entry)]));
    }
    return value;
  };
  return JSON.stringify(walk(JSON.parse(raw)));
}

const RENAME_SIMILARITY = '70%';

function renamesAgainst(root: string, baseRef: string, view: 'worktree' | 'index'): Map<string, string> {
  const args = [
    'diff',
    `-M${RENAME_SIMILARITY}`,
    '--name-status',
    '-z',
    ...(view === 'index' ? ['--cached'] : []),
    baseRef,
  ];
  const fields = gitOutput(root, args).split('\0');
  const renames = new Map<string, string>();
  for (let index = 0; index < fields.length;) {
    const status = fields[index];
    if (!status) break;
    if (status.startsWith('R')) {
      renames.set(posixPath(fields[index + 1]), posixPath(fields[index + 2]));
      index += 3;
    } else index += status.startsWith('C') ? 3 : 2;
  }
  return renames;
}

function changedFilesAgainst(root: string, baseRef: string, view: 'worktree' | 'index'): string[] {
  const args =
    view === 'index' ? ['diff', '--cached', '--name-only', '-z', baseRef] : ['diff', '--name-only', '-z', baseRef];
  const changed = gitOutput(root, args).split('\0').filter(Boolean);
  if (view === 'worktree') {
    changed.push(...gitOutput(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean));
  }
  return uniqueSorted(changed.map(posixPath));
}

const CHECKER_ENTRY_FILES = [
  'scripts/check-architecture.ts',
  'scripts/workflow-guard.ts',
  'src/shared/workflow/architecture-check.ts',
  'src/shared/workflow/cli.ts',
  'src/shared/workflow/commands.ts',
] as const;

const CHECKER_NON_TS_FILES = [
  '.githooks/pre-commit',
  'package.json',
  'pnpm-lock.yaml',
  ...ARCHITECTURE_TSCONFIGS,
] as const;

export function checkerExecutionClosure(snapshot: ArchitectureSnapshot): string[] {
  const outgoing = new Map<string, string[]>();
  for (const edge of snapshot.edges) {
    const targets = outgoing.get(edge.from) ?? [];
    targets.push(edge.to);
    outgoing.set(edge.from, targets);
  }
  const closure = new Set<string>(CHECKER_ENTRY_FILES);
  const queue: string[] = [...CHECKER_ENTRY_FILES];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const target of outgoing.get(current) ?? []) {
      if (closure.has(target)) continue;
      closure.add(target);
      queue.push(target);
    }
  }
  return uniqueSorted([...closure, ...CHECKER_NON_TS_FILES]);
}

function unstagedCheckerFiles(root: string, snapshot: ArchitectureSnapshot): string[] {
  const closure = new Set(checkerExecutionClosure(snapshot));
  return uniqueSorted(
    gitOutput(root, ['diff', '--name-only', '-z'])
      .split('\0')
      .filter(Boolean)
      .map(posixPath)
      .filter((file) => closure.has(file)),
  );
}

function productionFilesAtRef(root: string, ref: string): string[] {
  try {
    return uniqueSorted(
      gitOutput(root, ['ls-tree', '-r', '--name-only', '-z', ref, '--', ...PRODUCTION_TYPESCRIPT_ROOTS])
        .split('\0')
        .filter(Boolean)
        .map(posixPath)
        .filter(isProductionTypeScript),
    );
  } catch {
    return [];
  }
}

export function createArchitectureBaseline(rootInput: string, view: 'worktree' | 'index' = 'worktree'): ImportBaseline {
  const root = repoRoot(rootInput);
  const rawOwnership = readRepositoryFile(root, OWNERSHIP_PATH, view);
  if (rawOwnership === null) throw new Error(`Missing ${OWNERSHIP_PATH}`);
  const ownership = parseOwnership(rawOwnership);
  const rawLimits = readRepositoryFile(root, HARNESS_LIMITS_PATH, view);
  if (rawLimits === null) throw new Error(`Missing ${HARNESS_LIMITS_PATH}`);
  const limits = parseHarnessLimits(rawLimits);
  const snapshot = buildArchitectureSnapshot(root, view);
  const empty: ImportBaseline = {
    version: 1,
    unmappedFiles: [],
    violations: [],
    unclassifiedEdges: [],
    dynamicLoadSites: [],
    skillMirrorDrift: [],
  };
  const evaluation = evaluateArchitecture({
    snapshot,
    ownership,
    baseline: empty,
    fileText: (file) => readRepositoryFile(root, file, view),
    limits,
  });
  return measuredBaseline(evaluation);
}

function measuredBaseline(evaluation: ArchitectureEvaluation): ImportBaseline {
  return {
    version: 1,
    unmappedFiles: evaluation.unmappedFiles,
    violations: evaluation.violations,
    unclassifiedEdges: evaluation.unclassifiedEdges,
    dynamicLoadSites: evaluation.dynamicLoadSites,
    skillMirrorDrift: evaluation.skillMirrorDrift,
    featureMarkerCounts: evaluation.featureMarkerCounts,
    directConfigReads: evaluation.directConfigReads,
    forbiddenFeatureImports: evaluation.forbiddenFeatureImports,
  };
}

export function serializeArchitectureBaseline(baseline: ImportBaseline): string {
  return `${JSON.stringify(
    {
      version: 1,
      unmappedFiles: uniqueSorted(baseline.unmappedFiles),
      violations: [...baseline.violations].sort(compareEdges),
      unclassifiedEdges: [...baseline.unclassifiedEdges].sort(compareEdges),
      dynamicLoadSites: [...baseline.dynamicLoadSites].sort(compareDynamicLoadSites),
      skillMirrorDrift: [...baseline.skillMirrorDrift].sort(compareSkillMirrorDrift),
      featureMarkerCounts: [...(baseline.featureMarkerCounts ?? [])].sort((a, b) => a.file.localeCompare(b.file, 'en')),
      directConfigReads: [...(baseline.directConfigReads ?? [])].sort(compareDirectConfigReads),
      forbiddenFeatureImports: [...(baseline.forbiddenFeatureImports ?? [])].sort(compareForbiddenFeatureImports),
    },
    null,
    2,
  )}\n`;
}

export function runArchitectureCheck(options: RunArchitectureCheckOptions): {
  result: WorkflowResult;
  report: string;
  evaluation?: ArchitectureEvaluation;
} {
  const root = repoRoot(options.root);
  const view = options.sourceView ?? 'worktree';
  try {
    const rawOwnership = readRepositoryFile(root, OWNERSHIP_PATH, view);
    const rawBaseline = readRepositoryFile(root, BASELINE_PATH, view);
    if (rawOwnership === null || rawBaseline === null) {
      const missing = [rawOwnership === null ? OWNERSHIP_PATH : null, rawBaseline === null ? BASELINE_PATH : null]
        .filter(Boolean)
        .join(', ');
      return { result: block(`architecture check configuration missing: ${missing}`), report: '' };
    }
    const ownership = parseOwnership(rawOwnership);
    const baseline = parseBaseline(rawBaseline);
    const rawLimits = readRepositoryFile(root, HARNESS_LIMITS_PATH, view);
    if (rawLimits === null) {
      return { result: block(`architecture check configuration missing: ${HARNESS_LIMITS_PATH}`), report: '' };
    }
    const limits = parseHarnessLimits(rawLimits);
    const snapshot = buildArchitectureSnapshot(root, view);
    const baseRef = options.baseRef;
    if (baseRef) gitOutput(root, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
    const translateBase = baseRef
      ? baseRenameTranslator(
          renamesAgainst(root, baseRef, view),
          gitOutput(root, ['ls-tree', '-r', '--name-only', '-z', baseRef]).split('\0').filter(Boolean),
        )
      : (value: string) => value;
    const rawBaseBaseline = baseRef ? translateJsonPaths(gitFile(root, baseRef, BASELINE_PATH), translateBase) : null;
    const rawBaseOwnership = baseRef ? translateJsonPaths(gitFile(root, baseRef, OWNERSHIP_PATH), translateBase) : null;
    if ((rawBaseBaseline === null) !== (rawBaseOwnership === null)) {
      return {
        result: block('architecture bootstrap rejected: base contains only one architecture configuration file'),
        report: 'Architecture check: ERROR\nbase must contain both ownership and baseline, or neither during bootstrap',
      };
    }
    const baseBaseline = rawBaseBaseline === null ? null : parseBaseline(rawBaseBaseline);
    const baseOwnership = rawBaseOwnership === null ? null : parseOwnership(rawBaseOwnership);
    const rawBaseLimits = baseRef
      ? translateJsonPaths(gitFile(root, baseRef, HARNESS_LIMITS_PATH), translateBase)
      : null;
    const baseLimits = rawBaseLimits === null ? null : parseHarnessLimits(rawBaseLimits);
    const changedFiles = options.changedFiles ?? (baseRef ? changedFilesAgainst(root, baseRef, view) : []);
    const readFile = repositoryReader(root, view);
    const evaluation = evaluateArchitecture({
      snapshot,
      ownership,
      baseline,
      baseBaseline: baseRef ? baseBaseline : undefined,
      baseOwnership: baseRef ? baseOwnership : undefined,
      changedFiles,
      fileExists: (file) => readFile(file) !== null,
      fileText: readFile,
      commentOnlyFiles: baseRef ? commentOnlyFilesAgainst(root, baseRef, view, changedFiles) : [],
      limits,
      baseLimits,
      trackedFiles: listTrackedFiles(root, view),
    });
    const isBootstrap = Boolean(baseRef && rawBaseBaseline === null && rawBaseOwnership === null);
    if (options.rejectUnstagedCheckerChanges && !isBootstrap) {
      for (const file of unstagedCheckerFiles(root, snapshot)) {
        evaluation.issues.push(
          issue('unstaged-checker-change', `pre-commit checker closure differs from the Git index: ${file}`),
        );
      }
    }
    if (isBootstrap) {
      const baseProductionFiles = new Set(productionFilesAtRef(root, baseRef!));
      const changedExistingProduction = changedFiles.filter((file) => baseProductionFiles.has(file));
      for (const file of changedExistingProduction) {
        evaluation.issues.push(
          issue(
            'bootstrap-production-change',
            `initial architecture bootstrap may not change existing production source: ${file}`,
          ),
        );
      }
      if (rawBaseline !== serializeArchitectureBaseline(measuredBaseline(evaluation))) {
        evaluation.issues.push(
          issue(
            'bootstrap-baseline-mismatch',
            'initial architecture baseline is not byte-equal to the measured snapshot',
          ),
        );
      }
    }
    evaluation.issues.sort((a, b) => `${a.code}\u0000${a.message}`.localeCompare(`${b.code}\u0000${b.message}`, 'en'));
    const status = evaluation.issues.length === 0 ? 'PASS' : 'FAIL';
    const lines = [
      `Architecture check: ${status}`,
      `production TypeScript files: ${snapshot.productionFiles.length}`,
      `mapped: ${evaluation.mappedFiles.length}`,
      `unmapped: ${evaluation.unmappedFiles.length}`,
      `local import edges: ${snapshot.edges.length}`,
      `baseline reverse imports: ${evaluation.violations.length}`,
      `baseline unclassified edges: ${evaluation.unclassifiedEdges.length}`,
      `baseline dynamic load sites: ${evaluation.dynamicLoadSites.length}`,
      `skill mirror drift entries: ${evaluation.skillMirrorDrift.length}`,
      `core -> feature edges (in reverse imports): ${evaluation.coreFeatureEdges.length}`,
      `feature marker lines in core files: ${evaluation.featureMarkerCounts.reduce((sum, entry) => sum + entry.count, 0)}`,
      `direct config reads in feature files: ${evaluation.directConfigReads.reduce((sum, entry) => sum + entry.count, 0)}`,
      `forbidden core imports in feature files: ${evaluation.forbiddenFeatureImports.length}`,
      `duplicated source files: ${evaluation.duplicateSources.length}`,
      `issues: ${evaluation.issues.length}`,
      'line limits:',
      ...limits.lineLimits.map((limit) => {
        const text = readRepositoryFile(root, limit.file, view);
        const lines = text === null ? 'missing' : String(countLines(text));
        return `- ${limit.file}: ${lines} / ${limit.maxLines} (target ${limit.targetMaxLines})`;
      }),
      'unmapped files:',
      ...evaluation.unmappedFiles.map((file) => `- ${file}`),
      'reverse import baseline:',
      ...evaluation.violations.map((edge) => `- ${edge.from} -> ${edge.to} [${edge.kind}]`),
      'unclassified edge baseline:',
      ...evaluation.unclassifiedEdges.map((edge) => `- ${edge.from} -> ${edge.to} [${edge.kind}]`),
      'dynamic load baseline:',
      ...evaluation.dynamicLoadSites.map(
        (site) => `- ${site.from} ${site.kind} ${JSON.stringify(site.expression)} occurrence ${site.occurrence}`,
      ),
      'skill mirror drift baseline:',
      ...evaluation.skillMirrorDrift.map((entry) => `- ${entry.relativePath}`),
      'core -> feature edges:',
      ...evaluation.coreFeatureEdges.map((edge) => `- ${edge.from} -> ${edge.to} [${edge.kind}]`),
      'feature marker baseline:',
      ...evaluation.featureMarkerCounts.map((entry) => `- ${entry.file}: ${entry.count}`),
      'direct config read baseline:',
      ...evaluation.directConfigReads.map((entry) => `- ${entry.from} via ${entry.via}: ${entry.count}`),
      'forbidden feature import baseline:',
      ...evaluation.forbiddenFeatureImports.map((entry) => `- ${entry.from} imports ${entry.symbol}`),
      'issues:',
      ...evaluation.issues.map((entry) => `- ${entry.code}: ${entry.message}`),
    ];
    const report = lines.join('\n');
    return {
      result:
        evaluation.issues.length === 0
          ? pass('architecture check passed', {
              productionFiles: snapshot.productionFiles.length,
              mapped: evaluation.mappedFiles.length,
              unmapped: evaluation.unmappedFiles.length,
              violations: evaluation.violations.length,
              unclassifiedEdges: evaluation.unclassifiedEdges.length,
              dynamicLoadSites: evaluation.dynamicLoadSites.length,
              skillMirrorDrift: evaluation.skillMirrorDrift.length,
              coreFeatureEdges: evaluation.coreFeatureEdges.length,
              featureMarkerLines: evaluation.featureMarkerCounts.reduce((sum, entry) => sum + entry.count, 0),
              directConfigReads: evaluation.directConfigReads.reduce((sum, entry) => sum + entry.count, 0),
              forbiddenFeatureImports: evaluation.forbiddenFeatureImports.length,
              duplicateSources: evaluation.duplicateSources.length,
            })
          : block(
              'architecture check failed',
              'Run pnpm workflow arch-check --report and address every listed issue.',
              {
                report,
              },
            ),
      report,
      evaluation,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      result: block(`architecture check failed to run: ${message}`),
      report: `Architecture check: ERROR\n${message}`,
    };
  }
}
