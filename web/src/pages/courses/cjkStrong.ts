interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

const CJK = /[\u2010-\u2027\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uff00-\uffef]/;
const PAIR = /\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*/g;

function strongNodes(value: string): MdNode[] | null {
  const out: MdNode[] = [];
  let last = 0;
  PAIR.lastIndex = 0;
  for (let match = PAIR.exec(value); match; match = PAIR.exec(value)) {
    const inner = match[1];
    const before = value[match.index - 1] ?? '';
    const after = value[match.index + match[0].length] ?? '';
    const cjk = [before, inner[0], inner[inner.length - 1], after].some((ch) => ch !== '' && CJK.test(ch));
    if (!cjk) continue;
    if (match.index > last) out.push({ type: 'text', value: value.slice(last, match.index) });
    out.push({ type: 'strong', children: [{ type: 'text', value: inner }] });
    last = match.index + match[0].length;
  }
  if (out.length === 0) return null;
  if (last < value.length) out.push({ type: 'text', value: value.slice(last) });
  return out;
}

function walk(node: MdNode): void {
  if (!node.children || node.type === 'code' || node.type === 'inlineCode') return;
  const next: MdNode[] = [];
  for (const child of node.children) {
    const replaced = child.type === 'text' && child.value?.includes('**') ? strongNodes(child.value) : null;
    if (replaced) next.push(...replaced);
    else {
      walk(child);
      next.push(child);
    }
  }
  node.children = next;
}

/**
 * Bold that CommonMark leaves as literal asterisks when `**` touches CJK punctuation on one side and text on the
 * other, as in `：**……的对象。**两边`. Runs after parsing, so code spans and blocks are never touched, and only
 * pairs that stayed literal text with CJK around them become bold.
 */
export function remarkCjkStrong() {
  return (tree: MdNode) => walk(tree);
}

const ZERO_WIDTH_SPACE = '​';
const CODE_OR_FENCE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/;
const STRONG_PAIR = /\*\*(?=[^\s*])([^*\n]*?[^\s*])\*\*/g;

/**
 * CommonMark decides whether `**` can open or close from the characters beside
 * it, so a bold run touching Chinese punctuation is mispaired while parsing,
 * and with two runs in a paragraph no later tree repair can recover it. A
 * zero-width space just inside each pair makes both markers valid.
 * `remarkStripZeroWidth` takes it out again.
 */
export function prepareCjkStrong(text: string): string {
  return text
    .split(CODE_OR_FENCE)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(STRONG_PAIR, (_, inner: string) => `**${ZERO_WIDTH_SPACE}${inner}${ZERO_WIDTH_SPACE}**`),
    )
    .join('');
}

interface TextLike {
  type: string;
  value?: string;
  children?: TextLike[];
}

export function remarkStripZeroWidth() {
  const strip = (node: TextLike): void => {
    if (node.type === 'text' && node.value) node.value = node.value.split(ZERO_WIDTH_SPACE).join('');
    node.children?.forEach(strip);
  };
  return (tree: TextLike) => strip(tree);
}
