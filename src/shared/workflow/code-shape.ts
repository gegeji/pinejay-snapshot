import * as ts from 'typescript-eslint-compiler';

const STYLE_ONLY_KEYS = new Set([
  'pos',
  'end',
  'flags',
  'modifierFlagsCache',
  'transformFlags',
  'id',
  'parent',
  'original',
  'emitNode',
  'symbol',
  'localSymbol',
  'locals',
  'nextContainer',
  'flowNode',
  'jsDoc',
  'jsDocCache',
  'multiLine',
  'hasTrailingComma',
  'singleQuote',
  'numericLiteralFlags',
  'templateFlags',
  'hasExtendedUnicodeEscape',
  'isUnterminated',
  'containsOnlyTriviaWhiteSpaces',
  'kind',
  'text',
  'nodeCount',
  'identifierCount',
  'symbolCount',
]);

const MEANINGFUL_FLAGS =
  ts.NodeFlags.Let |
  ts.NodeFlags.Const |
  ts.NodeFlags.Using |
  ts.NodeFlags.AwaitUsing |
  ts.NodeFlags.Namespace |
  ts.NodeFlags.NestedNamespace |
  ts.NodeFlags.GlobalAugmentation |
  ts.NodeFlags.OptionalChain;

function scriptKind(file: string): ts.ScriptKind {
  if (/\.[cm]?jsx?$/.test(file)) return file.endsWith('x') ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  return file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

export function jsxTextValue(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/);
  const kept: string[] = [];
  lines.forEach((line, index) => {
    let value = line;
    if (index > 0) value = value.replace(/^[ \t]+/, '');
    if (index < lines.length - 1) value = value.replace(/[ \t]+$/, '');
    if (value) kept.push(value);
  });
  return kept.join(' ');
}

function jsxChildren(children: readonly ts.JsxChild[], source: ts.SourceFile): string[] {
  const out: string[] = [];
  let text: string | null = null;
  const flush = (): void => {
    if (text) out.push(`JsxText(${JSON.stringify(text)})`);
    text = null;
  };
  for (const child of children) {
    if (ts.isJsxExpression(child) && !child.expression && !child.dotDotDotToken) {
      flush();
      continue;
    }
    if (ts.isJsxText(child)) {
      text = (text ?? '') + jsxTextValue(child.text);
      continue;
    }
    flush();
    out.push(shape(child, source));
  }
  flush();
  return out;
}

function shape(node: ts.Node, source: ts.SourceFile): string {
  if (ts.isParenthesizedExpression(node)) return shape(node.expression, source);
  if (ts.isParenthesizedTypeNode(node)) return shape(node.type, source);
  const parts: string[] = [ts.SyntaxKind[node.kind]];
  const flags = node.flags & MEANINGFUL_FLAGS;
  if (flags) parts.push(`flags=${flags}`);
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) parts.push(node.text);
  else if (!ts.isSourceFile(node)) {
    const text = (node as unknown as { text?: unknown }).text;
    if (typeof text === 'string') parts.push(JSON.stringify(text));
  }
  for (const [key, value] of Object.entries(node)) {
    if (STYLE_ONLY_KEYS.has(key)) continue;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
      parts.push(`${key}=${String(value)}`);
    }
  }
  if (ts.isJsxElement(node)) {
    return `(${parts.join(' ')} ${shape(node.openingElement, source)} [${jsxChildren(node.children, source).join(' ')}] ${shape(node.closingElement, source)})`;
  }
  if (ts.isJsxFragment(node)) {
    return `(${parts.join(' ')} [${jsxChildren(node.children, source).join(' ')}])`;
  }
  const children: string[] = [];
  ts.forEachChild(
    node,
    (child) => {
      children.push(shape(child, source));
    },
    (list) => {
      children.push(`[${list.map((child) => shape(child, source)).join(' ')}]`);
    },
  );
  return `(${parts.join(' ')}${children.length ? ' ' + children.join(' ') : ''})`;
}

export function codeShape(text: string, file: string): string {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const diagnostics = (source as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics ?? [];
  return `${diagnostics.length ? 'PARSE-ERRORS ' : ''}${shape(source, source)}`;
}
