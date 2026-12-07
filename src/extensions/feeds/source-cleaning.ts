import { createHash } from 'node:crypto';
import { parseFragment } from 'parse5';

interface Node {
  nodeName: string;
  value?: string;
  tagName?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: Node[];
}
export interface FeedSourceFragment {
  part_key: string;
  title: string;
  text: string;
  links: string[];
  evidence_complete: boolean;
}
export interface CleanFeedSource {
  version: string;
  text: string;
  fragments: FeedSourceFragment[];
  truncated: boolean;
}
export function cleanFeedSource(body: string, title: string, budget = 60000): CleanFeedSource {
  const headings: Array<{ title: string; start: number }> = [];
  let text = '';
  const links = new Set<string>();
  const visit = (node: Node): void => {
    const tag = node.tagName ?? node.nodeName;
    if (['script', 'style', 'nav', 'footer', 'header', 'noscript', 'svg', 'form'].includes(tag)) return;
    if (node.nodeName === '#comment') return;
    if (node.nodeName === '#text') {
      text += node.value ?? '';
      return;
    }
    const block = /^(p|div|li|article|section|blockquote|h[1-6]|br|td|tr)$/.test(tag);
    if (block) text += '\n';
    const start = text.length;
    for (const child of node.childNodes ?? []) visit(child);
    const style = node.attrs?.find((attribute) => attribute.name === 'style')?.value ?? '';
    const newsletterHeading = tag === 'td' && /(?:font(?:-size)?\s*:\s*)(?:2[4-9]|3\d)px/i.test(style);
    if (/^h[1-6]$/.test(tag) || newsletterHeading) headings.push({ title: text.slice(start).trim(), start });
    const href = node.attrs?.find((attribute) => attribute.name === 'href')?.value;
    if (tag === 'a' && href && /^https?:\/\//.test(href)) {
      links.add(href);
      text += ` (${href})`;
    }
    if (block) text += '\n';
  };
  if (/<[a-z][\s\S]*>/i.test(body)) visit(parseFragment(body) as Node);
  else text = body;
  const clean = (value: string) =>
    value
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  const fullText = clean(text);
  const multiTopic =
    /简报|速览|盘点|快讯|newsletter|briefing|news\s+roundup|Today in Science|latest science news/i.test(
      title + '\n' + fullText.slice(0, 1200),
    ) && headings.length > 1;
  const parts = multiTopic
    ? headings
        .map((heading, i) => ({ title: heading.title, text: clean(text.slice(heading.start, headings[i + 1]?.start)) }))
        .filter((part) => part.text.length >= 100)
    : [{ title, text: fullText }];
  const fragments = (parts.length ? parts : [{ title, text: fullText }]).map((part, i) => ({
    part_key: `p${i + 1}-${createHash('sha256')
      .update(part.title + part.text)
      .digest('hex')
      .slice(0, 12)}`,
    title: part.title,
    text: Array.from(part.text).slice(0, budget).join(''),
    links: [...links].filter((link) => part.text.includes(link)),
    evidence_complete:
      part.text.length >= 500 && Array.from(part.text).length <= budget && !/\[[^\]\n]*truncated[^\]\n]*\]/i.test(body),
  }));
  const truncated = Array.from(fullText).length > budget;
  return {
    version: `clean-v1:${createHash('sha256').update(body).digest('hex')}`,
    text:
      Array.from(fullText).slice(0, budget).join('') +
      (truncated ? '\n[cleaned source truncated; read saved source for the rest]' : ''),
    fragments,
    truncated,
  };
}
