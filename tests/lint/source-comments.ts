import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript-eslint-compiler';

export interface Fragment {
  line: number;
  text: string;
}

function extension(path: string): string {
  const dot = path.lastIndexOf('.');
  return dot === -1 ? '' : path.slice(dot);
}

export function listSourceFiles(dir: string, extensions: ReadonlySet<string>): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listSourceFiles(path, extensions));
    else if (extensions.has(extension(path))) files.push(path);
  }
  return files;
}

// Walks the parsed tree rather than a bare scanner loop: without a parser the
// scanner misreads the closing backtick of a template with a substitution as a
// new template and swallows the rest of the file, comments included. Every
// comment is trivia attached to some token (trailing ones to EndOfFileToken),
// so visiting every token's ranges covers every comment.
export function commentFragments(source: string, file: string): Fragment[] {
  return commentsIn(parse(source, file), source);
}

function parse(source: string, file: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
}

function commentsIn(sourceFile: ts.SourceFile, source: string): Fragment[] {
  const ranges = new Map<string, ts.CommentRange>();

  const collect = (found: ts.CommentRange[] | undefined): void => {
    for (const range of found ?? []) ranges.set(`${range.pos}:${range.end}`, range);
  };

  const visit = (node: ts.Node): void => {
    collect(ts.getLeadingCommentRanges(source, node.getFullStart()));
    collect(ts.getTrailingCommentRanges(source, node.getEnd()));
    for (const child of node.getChildren(sourceFile)) visit(child);
  };
  visit(sourceFile);

  return [...ranges.values()]
    .sort((a, b) => a.pos - b.pos)
    .map((range) => ({
      line: ts.getLineAndCharacterOfPosition(sourceFile, range.pos).line + 1,
      text: source.slice(range.pos, range.end),
    }));
}

const TEST_FUNCTIONS = new Set(['describe', 'it', 'test']);

function rootName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return rootName(expression.expression);
  return undefined;
}

const CURRIED_MODIFIERS = new Set(['each', 'skipIf', 'runIf']);

function curriedTarget(callee: ts.Expression): ts.Expression | undefined {
  if (ts.isTaggedTemplateExpression(callee)) callee = callee.tag;
  else if (ts.isCallExpression(callee)) callee = callee.expression;
  else return undefined;
  return ts.isPropertyAccessExpression(callee) && CURRIED_MODIFIERS.has(callee.name.text) ? callee : undefined;
}

export function testTitleFragments(source: string, file = 'sample.test.ts'): Fragment[] {
  return hasTestTitles(file) ? titlesIn(parse(source, file)) : [];
}

function hasTestTitles(file: string): boolean {
  return /\.[cm]?[jt]sx?$/.test(file);
}

function titlesIn(sourceFile: ts.SourceFile): Fragment[] {
  const fragments: Fragment[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = rootName(curriedTarget(callee) ?? callee);
      const title = node.arguments[0];
      if (name && TEST_FUNCTIONS.has(name) && title && ts.isStringLiteralLike(title)) {
        fragments.push({
          line: ts.getLineAndCharacterOfPosition(sourceFile, title.getStart(sourceFile)).line + 1,
          text: title.text,
        });
      } else if (name && TEST_FUNCTIONS.has(name) && title && ts.isTemplateExpression(title)) {
        fragments.push({
          line: ts.getLineAndCharacterOfPosition(sourceFile, title.getStart(sourceFile)).line + 1,
          text: title.getText(sourceFile).slice(1, -1),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return fragments;
}

const fragmentsByFile = new Map<string, Fragment[]>();

export function sourceFragments(file: string): Fragment[] {
  const cached = fragmentsByFile.get(file);
  if (cached) return cached;
  const source = readFileSync(file, 'utf8');
  const sourceFile = parse(source, file);
  const fragments = [...commentsIn(sourceFile, source), ...(hasTestTitles(file) ? titlesIn(sourceFile) : [])];
  fragmentsByFile.set(file, fragments);
  return fragments;
}
