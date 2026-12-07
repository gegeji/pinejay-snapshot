import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as ts from 'typescript-eslint-compiler';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const SHARED_DIR = path.join(REPO_ROOT, 'src', 'shared', 'contracts', 'shared');

const FORBIDDEN_GLOBALS = new Set([
  'process',
  'Bun',
  'Deno',
  'globalThis',
  'window',
  'self',
  'document',
  'require',
  'fetch',
  'Buffer',
  'eval',
  'Function',
  'setTimeout',
  'setInterval',
]);

const PURE_CONSTRUCTORS = new Set(['Set', 'Map', 'RegExp']);

const ALLOWED_TOP_LEVEL = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.ImportDeclaration,
  ts.SyntaxKind.ExportDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.VariableStatement,
  ts.SyntaxKind.EnumDeclaration,
]);

function isPropertyName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent)) {
    return (ts.isPropertyAccessExpression(parent) ? parent.name : parent.right) === node;
  }
  return (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === node
  );
}

function topLevelBindings(sourceFile: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause) {
      const clause = statement.importClause;
      if (clause.name) names.add(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) names.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings))
        for (const element of bindings.elements) names.add(element.name.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
      }
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) &&
      statement.name
    ) {
      names.add(statement.name.text);
    }
  }
  return names;
}

function sharedContractViolations(file: string, source: string, sharedDir = SHARED_DIR): string[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  const report = (node: ts.Node, reason: string): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    violations.push(`${line + 1}: ${reason}`);
  };
  const shadowed = topLevelBindings(sourceFile);

  const checkSpecifier = (node: ts.Node, specifier: string): void => {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
      report(node, `imports "${specifier}"; only relative imports inside the shared directory are allowed`);
      return;
    }
    const target = path.resolve(path.dirname(file), specifier);
    const relative = path.relative(sharedDir, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      report(node, `imports "${specifier}", which leaves the shared directory`);
    }
  };

  const checkLoadTime = (node: ts.Node | undefined): void => {
    if (!node) return;
    if (ts.isFunctionLike(node) || ts.isClassStaticBlockDeclaration(node)) return;
    if (ts.isCallExpression(node) && node.expression.kind !== ts.SyntaxKind.ImportKeyword) {
      report(node, 'calls a function while the module loads');
    } else if (ts.isNewExpression(node)) {
      const callee = node.expression;
      const pure = ts.isIdentifier(callee) && PURE_CONSTRUCTORS.has(callee.text) && !shadowed.has(callee.text);
      if (!pure) report(node, 'constructs an object other than Set, Map or RegExp while the module loads');
    } else if (ts.isTaggedTemplateExpression(node)) {
      report(node, 'runs a tagged template while the module loads');
    }
    ts.forEachChild(node, checkLoadTime);
  };

  for (const statement of sourceFile.statements) {
    if (!ALLOWED_TOP_LEVEL.has(statement.kind)) {
      report(statement, `top-level ${ts.SyntaxKind[statement.kind]} runs or exposes code at load time`);
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) checkLoadTime(declaration.initializer);
    } else if (ts.isClassDeclaration(statement)) {
      if (statement.heritageClauses) for (const clause of statement.heritageClauses) checkLoadTime(clause);
      for (const member of statement.members) {
        if (member.name && ts.isComputedPropertyName(member.name)) checkLoadTime(member.name);
        if (ts.isPropertyDeclaration(member) && member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) {
          checkLoadTime(member.initializer);
        }
      }
    } else if (ts.isEnumDeclaration(statement)) {
      for (const member of statement.members) checkLoadTime(member.initializer);
    }
  }

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      checkSpecifier(node, node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node)) {
      report(node, 'uses import = require()');
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      report(node, 'uses a dynamic import()');
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal)) {
        checkSpecifier(node, argument.literal.text);
      }
    } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      report(node, 'reads import.meta');
    } else if (ts.isClassStaticBlockDeclaration(node)) {
      report(node, 'has a class static block, which runs while the module loads');
    } else if (ts.isDecorator(node)) {
      report(node, 'uses a decorator, which runs while the module loads');
    } else if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text) && !isPropertyName(node)) {
      report(node, `references the runtime global ${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

function allFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? allFiles(full) : [full];
  });
}

function foreignFiles(dir: string): string[] {
  return allFiles(dir).filter((file) => !file.endsWith('.ts'));
}

describe('shared contract purity', () => {
  it('keeps every shared contract file free of runtime dependencies and load-time effects', () => {
    const files = allFiles(SHARED_DIR).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'));
    expect(files.length).toBeGreaterThan(0);
    const violations = files.flatMap((file) =>
      sharedContractViolations(file, fs.readFileSync(file, 'utf8')).map(
        (violation) => `${path.relative(REPO_ROOT, file)}:${violation}`,
      ),
    );
    expect(violations).toEqual([]);
  });

  it('holds only TypeScript sources', () => {
    expect(foreignFiles(SHARED_DIR).map((file) => path.relative(REPO_ROOT, file))).toEqual([]);
  });

  it('reports files of any other kind', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-contracts-purity-'));
    try {
      fs.mkdirSync(path.join(dir, 'nested'));
      for (const name of ['ok.ts', 'ok.test.ts', 'a.js', 'b.mts', 'c.cts', 'd.json', 'nested/f.tsx']) {
        fs.writeFileSync(path.join(dir, name), '');
      }
      expect(
        foreignFiles(dir)
          .map((file) => path.relative(dir, file))
          .sort(),
      ).toEqual(['a.js', 'b.mts', 'c.cts', 'd.json', path.join('nested', 'f.tsx')]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const sample = path.join(SHARED_DIR, 'sample.ts');

  it.each([
    ["import fs from 'node:fs';", 'node:fs'],
    ["import { Database } from 'bun:sqlite';", 'bun:sqlite'],
    ["import { z } from 'zod';", '"zod"'],
    ["import { log } from '../../log.js';", 'leaves the shared directory'],
    ["export { newId } from '../../util/ids.js';", 'leaves the shared directory'],
    ["export type Row = import('../../types.js').Row;", 'leaves the shared directory'],
    ["import x = require('./x.js');", 'require'],
    ["export async function load() { return import('./x.js'); }", 'dynamic import'],
    ['export const here = import.meta.url;', 'import.meta'],
    ['export const zone = process.env.TZ;', 'process'],
    ['export function get(url: string) { return fetch(url); }', 'fetch'],
    ['export const bun = typeof Bun;', 'Bun'],
    ['export const deno = typeof Deno;', 'Deno'],
    ['export const root = globalThis;', 'globalThis'],
    ['export const w = typeof window;', 'window'],
    ['export const s = typeof self;', 'self'],
    ['export function title() { return document.title; }', 'document'],
    ['export function bytes(text: string) { return Buffer.from(text); }', 'Buffer'],
    ['export function run(code: string) { return (0, eval)(code); }', 'eval'],
    ['export function make(code: string) { return new Function(code)(); }', 'Function'],
    ['export function later(fn: () => void) { setTimeout(fn, 1); }', 'setTimeout'],
    ['export function tick(fn: () => void) { setInterval(fn, 1); }', 'setInterval'],
    ["console.log('loaded');", 'ExpressionStatement'],
    ['if (Math.random() > 1) {}', 'IfStatement'],
    ['export default 42;', 'ExportAssignment'],
    ['export const X = console.log();', 'calls a function'],
    ["export const X = (() => { throw new Error('x'); })();", 'calls a function'],
    ['export const X = setInterval(() => {}, 1000);', 'calls a function'],
    ['export const KEYS = Object.freeze([1, 2]);', 'calls a function'],
    ['export const X = { [String(1)]: 1 };', 'calls a function'],
    ['export const X = new Date();', 'constructs an object'],
    ['class Set {}\nexport const X = new Set();', 'constructs an object'],
    ['export const X = new Set([String(1)]);', 'calls a function'],
    ['export const X = tag`x`;', 'tagged template'],
    ['export class C { static x = console.log(); }', 'calls a function'],
    ['export class C { static { console.log(); } }', 'static block'],
    ['export class C extends mixin() {}', 'calls a function'],
    ['export enum E { A = Number(1) }', 'calls a function'],
    ['@sealed export class C {}', 'decorator'],
    ['export class C { @logged method() {} }', 'decorator'],
  ])('rejects %s', (source, reason) => {
    const violations = sharedContractViolations(sample, source);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.join('\n')).toContain(reason);
  });

  it('accepts sibling imports, pure constants, shadowed property names and calls inside functions', () => {
    const source = [
      "import { FAILURE_CLASSES } from './failure.js';",
      "export type { Failure } from './failure.js';",
      'export interface Frame { process: string; fetch(): void }',
      'export const LIMITS = { require: 1, process: 2 } as const;',
      "export const KINDS: ReadonlySet<string> = new Set(['a', 'b']);",
      "export const INDEX = new Map([['a', 1]]);",
      "export const TOKEN = new RegExp('^sk-[a-z]+$');",
      'export const PATTERN = /^[a-z]+$/u;',
      'export const COUNT = FAILURE_CLASSES.length;',
      'export function newId(prefix: string): string {',
      '  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;',
      '}',
      'export const label = (kind: string): string => kind.toUpperCase();',
      'export class Failure2 extends Error { readonly at = Date.now(); static of(m: string) { return new Failure2(m); } }',
      'export function frameProcess(frame: Frame): string { return frame.process; }',
    ].join('\n');
    expect(sharedContractViolations(sample, source)).toEqual([]);
  });
});
