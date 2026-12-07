import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import * as ts from 'typescript-eslint-compiler';
import { describe, expect, it } from 'vitest';

const GLYPHS = /[·→←↑↓↗↘⇒›‹»«▸▾▶▼◀▲✓✔✗✕×•●○◦★☆≈⚠ℹ⋯]/u;
const PLAIN_UNDERLINE = /(?:^|\s)underline(?:\s|$)/;
const OFF_SITE = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i;
const DIRECTION_ICON = /^(?:Arrow|Move|Chevron|Corner|Undo|Redo)/;
const DIRECTION_ICONS = new Set([
  'ArrowLeft',
  'ChevronLeft',
  'ArrowRight',
  'MoveRight',
  'ChevronRight',
  'ChevronDown',
  'ChevronsUpDown',
  'ArrowUp',
  'ArrowDown',
]);

const ICON_FILES: Record<string, Record<string, string>> = {
  ArrowUp: {
    'web/src/pages/development/DeskListDrawer.tsx': 'Moves a desk one place up in the order the user sets.',
  },
  ArrowDown: {
    'web/src/pages/development/DeskListDrawer.tsx': 'Moves a desk one place down in the order the user sets.',
  },
  MoveRight: {
    'web/src/pages/GroupConfigPage.tsx': 'A becomes B: a setting before saving, then the value it becomes.',
    'web/src/components/problems/ProblemInspection.tsx':
      'A leads to B: an error-path edge that skips the step next to it.',
  },
  ArrowRight: {
    'web/src/components/ui/TextLink.tsx': 'The `go` intent: a standalone jump to another page of the panel.',
    'web/src/components/runtime-board/EntityLink.tsx': 'Opens the session, issue or event page it names, in the panel.',
  },
  ExternalLink: {
    'web/src/components/ui/TextLink.tsx': 'The `external` intent: another site, a new tab, or an app link.',
    'web/src/pages/ServerLoginPage.tsx': 'Opens the login viewer in a new tab.',
    'web/src/pages/ClaudeDesktopPage.tsx': 'Opens the desktop viewer in a new tab.',
  },
};

/** lucide-react exports every icon also as `<Name>Icon` and `Lucide<Name>`. */
function iconName(imported: string): string {
  return imported.replace(/^Lucide(?=[A-Z])/, '').replace(/Icon$/, '');
}

const ALLOWED: Record<string, { glyph?: string; underline?: true; reason: string }> = {
  'web/src/pages/handbook/HandbookFigures.tsx': {
    glyph: '→',
    reason:
      'Figure notes in the handbook source mark a field pointing to another table with an arrow; the page writes it out as "points to <table>" instead.',
  },
  'web/src/components/ui/TextLink.tsx': {
    underline: true,
    reason: 'The faint underline of a link inside running text.',
  },
  'web/src/pages/chronicle/CheckViewBlocks.tsx': {
    underline: true,
    reason:
      'A quote block underlines the words the request is about inside the excerpt, as the approved boards draw it; it is not a link.',
  },
  'web/src/pages/wiki/WikiArticle.tsx': {
    underline: true,
    reason:
      'A topic page underlines and bolds only the citation number whose source is open below it, as the approved boards draw it; closed numbers have no underline.',
  },
};

const root = resolve(process.cwd());

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sources(path);
    return /\.(tsx|ts)$/.test(name) && !/\.test\.(tsx|ts)$/.test(name) && !name.endsWith('.d.ts') ? [path] : [];
  });
}

function attribute(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement, name: string): ts.JsxAttribute | undefined {
  return node.attributes.properties.find(
    (prop): prop is ts.JsxAttribute => ts.isJsxAttribute(prop) && prop.name.getText() === name,
  );
}

function literal(attr: ts.JsxAttribute | undefined): string | null {
  const init = attr?.initializer;
  if (!init) return null;
  if (ts.isStringLiteral(init)) return init.text;
  if (ts.isJsxExpression(init) && init.expression && ts.isStringLiteralLike(init.expression))
    return init.expression.text;
  return null;
}

function leadingText(node: ts.Node): string | null {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text;
  return null;
}

function addressBuilders(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const builds = (node: ts.Node): boolean => {
    const start = leadingText(node);
    if (start !== null && OFF_SITE.test(start)) return true;
    return ts.forEachChild(node, builds) ?? false;
  };
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body && builds(node.body)) names.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

function offSiteHref(attr: ts.JsxAttribute | undefined, builders: Set<string>): boolean {
  const value = literal(attr);
  if (value !== null) return OFF_SITE.test(value);
  const init = attr?.initializer;
  const expression = init && ts.isJsxExpression(init) ? init.expression : undefined;
  if (!expression) return false;
  const start = leadingText(expression);
  if (start !== null) return OFF_SITE.test(start);
  return ts.isCallExpression(expression) && ts.isIdentifier(expression.expression)
    ? builders.has(expression.expression.text)
    : false;
}

function offSiteIntent(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement, builders: Set<string>): string | null {
  if (!offSiteHref(attribute(node, 'href'), builders)) return null;
  const tag = node.tagName.getText();
  if (tag === 'TextLink') {
    const intent = literal(attribute(node, 'intent'));
    return intent === 'external' ? null : `links off-site with intent "${intent ?? '?'}" instead of "external"`;
  }
  if (tag === 'a') {
    const className = attribute(node, 'className')?.initializer?.getText() ?? '';
    const intent = /textLinkClass\(\s*['"](\w+)['"]/.exec(className)?.[1];
    return intent === 'external'
      ? null
      : `links off-site with ${intent ? `intent "${intent}"` : 'no TextLink intent'} instead of "external"`;
  }
  return null;
}

function findings(path: string, text = readFileSync(path, 'utf8')): string[] {
  const file = relative(root, path);
  const source = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const out: string[] = [];
  const allowed = ALLOWED[file];
  const builders = addressBuilders(source);
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /^lucide-react(?:\/|$)/.test(node.moduleSpecifier.text)
    ) {
      const bindings = node.importClause?.namedBindings;
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      if (
        node.moduleSpecifier.text !== 'lucide-react' ||
        node.importClause?.name ||
        (bindings && !ts.isNamedImports(bindings))
      )
        out.push(`${file}:${line} imports lucide-react other than by name, so the icon rules cannot see which icons`);
      for (const element of bindings && ts.isNamedImports(bindings) ? bindings.elements : []) {
        const icon = iconName((element.propertyName ?? element.name).text);
        const at = source.getLineAndCharacterOfPosition(element.getStart()).line + 1;
        if (DIRECTION_ICON.test(icon) && !DIRECTION_ICONS.has(icon))
          out.push(`${file}:${at} imports ${icon}, which has no meaning in the icon rules`);
        if (ICON_FILES[icon] && !ICON_FILES[icon][file])
          out.push(`${file}:${at} imports ${icon} but is not listed for it in ICON_FILES`);
      }
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const problem = offSiteIntent(node, builders);
      if (problem) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        out.push(`${file}:${line} ${problem}`);
      }
    }
    let value: string | null = null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) value = node.text;
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) value = node.text;
    else if (ts.isJsxText(node)) value = node.text;
    if (value !== null) {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      const glyph = GLYPHS.exec(value)?.[0];
      if (glyph && allowed?.glyph !== glyph) out.push(`${file}:${line} uses "${glyph}"`);
      if (PLAIN_UNDERLINE.test(value) && !allowed?.underline) out.push(`${file}:${line} underlines a link by default`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

describe('component text glyphs', () => {
  it('draws icons and separates facts by layout instead of text glyphs or default underlines', () => {
    const files = sources(join(root, 'web/src'));
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((file) => findings(file))).toEqual([]);
  });

  it('asks app links built by a helper for the external intent, like web addresses', () => {
    const page = (link: string) =>
      findings(
        join(root, 'web/src/pages/Example.tsx'),
        [
          'function appLink(word: string) {',
          '  return `eudic://dict/${word}`;',
          '}',
          'export const Page = () => (',
          '  <>',
          link,
          '  </>',
          ');',
        ].join('\n'),
      );
    expect(page(`<a href={appLink('x')} className={textLinkClass('inline')}>x</a>`)).toEqual([
      'web/src/pages/Example.tsx:6 links off-site with intent "inline" instead of "external"',
    ]);
    expect(page(`<a href="nowledgemem://memory/1" className={textLinkClass('go')}>x</a>`)).toHaveLength(1);
    expect(page('<TextLink intent="inline" href={`https://example.com/${id}`}>x</TextLink>')).toHaveLength(1);
    expect(page(`<TextLink intent="external" href={appLink('x')}>x</TextLink>`)).toEqual([]);
    expect(page(`<a href="#notes" className={textLinkClass('inline')}>x</a>`)).toEqual([]);
  });

  it('lets only the listed files import the single-meaning icons, by any name', () => {
    const page = (imports: string) =>
      findings(join(root, 'web/src/pages/Example.tsx'), `${imports}\nexport const x = 1;\n`);
    expect(page(`import { MoveRight } from 'lucide-react';`)).toEqual([
      'web/src/pages/Example.tsx:1 imports MoveRight but is not listed for it in ICON_FILES',
    ]);
    expect(page(`import { MoveRight as Arrow, LucideArrowRight, ExternalLinkIcon } from 'lucide-react';`)).toHaveLength(
      3,
    );
    expect(page(`import * as Icons from 'lucide-react';`)).toHaveLength(1);
    expect(page(`import MoveRight from 'lucide-react/dist/esm/icons/move-right';`)).toHaveLength(1);
    expect(page(`import { ArrowLeft, ChevronDown, X } from 'lucide-react';`)).toEqual([]);
    expect(
      findings(join(root, 'web/src/pages/GroupConfigPage.tsx'), `import { MoveRight } from 'lucide-react';\n`),
    ).toEqual([]);
  });

  it('keeps every exception tied to a file that still needs it', () => {
    for (const [icon, files] of Object.entries(ICON_FILES)) {
      for (const [file, reason] of Object.entries(files)) {
        expect(reason.trim(), `${icon} in ${file}`).not.toBe('');
        expect(readFileSync(join(root, file), 'utf8'), `${icon} in ${file}`).toMatch(new RegExp(`\\b${icon}\\b`));
      }
    }
    for (const [file, entry] of Object.entries(ALLOWED)) {
      expect(entry.reason.trim(), file).not.toBe('');
      const text = readFileSync(join(root, file), 'utf8');
      if (entry.glyph) expect(text, file).toContain(entry.glyph);
      if (entry.underline) expect(PLAIN_UNDERLINE.test(text), file).toBe(true);
    }
  });
});
