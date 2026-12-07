import { FIGURE_LANGS, hasOwnNumber } from './remarkHandbookBlocks';
import { forEachProseLine, headingAnchorId } from './sections';

export interface OutlineEntry {
  id: string;
  title: string;
  number: number | null;
  children: OutlineEntry[];
}

const HEADING_RE = /^(#{2,3}) +(.+?) *$/;

function plainHeading(text: string): string {
  return text.replace(/`([^`]*)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1');
}

export function chapterOutline(markdown: string, numbered: boolean): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  forEachProseLine(markdown, (line, fenced) => {
    if (fenced) return;
    const heading = HEADING_RE.exec(line);
    if (!heading) return;
    const title = plainHeading(heading[2]);
    const entry: OutlineEntry = { id: headingAnchorId(title), title, number: null, children: [] };
    if (heading[1] === '##') {
      entry.number = numbered && !hasOwnNumber(title) ? entries.length + 1 : null;
      entries.push(entry);
    } else {
      entries[entries.length - 1]?.children.push(entry);
    }
  });
  return entries;
}

export function outlineAnchorIds(entries: readonly OutlineEntry[]): Set<string> {
  return new Set(entries.flatMap((entry) => [entry.id, ...entry.children.map((child) => child.id)]));
}

export function countFigures(markdown: string): number {
  let count = 0;
  forEachProseLine(markdown, (_line, _fenced, openingInfo) => {
    const lang = openingInfo?.split(/\s/, 1)[0];
    if (lang && FIGURE_LANGS.has(lang)) count += 1;
  });
  return count;
}
