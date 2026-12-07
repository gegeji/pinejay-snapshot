interface MarkdownNode {
  type?: string;
  value?: string;
  children?: MarkdownNode[];
}

const CJK_BOUNDARY = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]/u;

export function normalizeCjkSoftBreaksInText(value: string): string {
  return value.replace(/[ \t]*\r?\n[ \t]*/g, (softBreak, offset: number, source: string) => {
    const before = source.slice(0, offset).match(/\S$/u)?.[0] ?? null;
    const after = source.slice(offset + softBreak.length).match(/^\S/u)?.[0] ?? null;
    return (before && CJK_BOUNDARY.test(before)) || (after && CJK_BOUNDARY.test(after)) ? '' : ' ';
  });
}

function normalizeNode(node: MarkdownNode): void {
  if (node.type === 'text' && typeof node.value === 'string') {
    node.value = normalizeCjkSoftBreaksInText(node.value);
  }
  for (const child of node.children ?? []) normalizeNode(child);
}

export function remarkNormalizeCjkSoftBreaks() {
  return (tree: MarkdownNode): void => normalizeNode(tree);
}
