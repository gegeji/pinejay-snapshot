export interface ChapterTab {
  key: string;
  label: string;
  body: string;
}

export interface ChapterTabs {
  lead: string;
  tabs: ChapterTab[];
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const TAB_MARKER_RE = /^ {0,3}<!--\s*tab:\s*([a-z][a-z0-9-]*)\s+(.+?)\s*-->\s*$/;

export function forEachProseLine(
  markdown: string,
  visit: (line: string, fenced: boolean, openingInfo?: string) => void,
): void {
  let openFence: string | null = null;
  for (const line of markdown.split('\n')) {
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1];
      if (openFence === null) {
        openFence = marker;
        visit(line, true, fence[2].trim());
        continue;
      } else if (marker[0] === openFence[0] && marker.length >= openFence.length && fence[2].trim() === '') {
        openFence = null;
      }
      visit(line, true);
      continue;
    }
    visit(line, openFence !== null);
  }
}

export function splitChapterTabs(markdown: string): ChapterTabs {
  const lead: string[] = [];
  const tabs: { key: string; label: string; lines: string[] }[] = [];
  forEachProseLine(markdown, (line, fenced) => {
    const marker = fenced ? null : TAB_MARKER_RE.exec(line);
    if (marker) {
      tabs.push({ key: marker[1], label: marker[2], lines: [] });
      return;
    }
    (tabs[tabs.length - 1]?.lines ?? lead).push(line);
  });
  return {
    lead: lead.join('\n').trim(),
    tabs: tabs.map(({ key, label, lines }) => ({ key, label, body: lines.join('\n').trim() })),
  };
}

export function headingAnchorId(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}
