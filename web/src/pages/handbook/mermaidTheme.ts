const TOKEN_NAMES = [
  '--bg-canvas',
  '--bg-sidebar',
  '--bg-surface',
  '--border',
  '--border',
  '--border-strong',
  '--text',
  '--text-muted',
  '--accent',
  '--accent-soft',
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--chart-5',
] as const;

type TokenName = (typeof TOKEN_NAMES)[number];

function readTokens(): Record<TokenName, string> {
  const styles = getComputedStyle(document.documentElement);
  const out = {} as Record<TokenName, string>;
  for (const name of TOKEN_NAMES) {
    out[name] = styles.getPropertyValue(name).trim();
  }
  return out;
}

export const HANDBOOK_MERMAID_FONT =
  "'Inter Variable', Inter, ui-sans-serif, system-ui, -apple-system, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";

export function handbookMermaidThemeVariables(): Record<string, string> {
  const t = readTokens();
  return {
    fontFamily: HANDBOOK_MERMAID_FONT,
    fontSize: '13px',
    background: t['--bg-canvas'],
    primaryColor: t['--bg-surface'],
    primaryTextColor: t['--text'],
    primaryBorderColor: t['--border'],
    secondaryColor: t['--bg-sidebar'],
    secondaryTextColor: t['--text'],
    secondaryBorderColor: t['--border'],
    tertiaryColor: t['--accent-soft'],
    tertiaryTextColor: t['--text'],
    tertiaryBorderColor: t['--border'],
    lineColor: t['--border-strong'],
    textColor: t['--text'],
    clusterBkg: t['--bg-sidebar'],
    clusterBorder: t['--border'],
    edgeLabelBackground: t['--bg-canvas'],
    actorBkg: t['--bg-surface'],
    actorBorder: t['--border'],
    actorTextColor: t['--text'],
    actorLineColor: t['--border-strong'],
    signalColor: t['--text'],
    signalTextColor: t['--text'],
    labelBoxBkgColor: t['--bg-sidebar'],
    labelBoxBorderColor: t['--border'],
    labelTextColor: t['--text'],
    loopTextColor: t['--text-muted'],
    noteBkgColor: t['--accent-soft'],
    noteTextColor: t['--text'],
    noteBorderColor: t['--border'],
    activationBkgColor: t['--bg-sidebar'],
    activationBorderColor: t['--border-strong'],
    pie1: t['--chart-1'],
    pie2: t['--chart-2'],
    pie3: t['--chart-3'],
    pie4: t['--chart-4'],
    pie5: t['--chart-5'],
    attributeBackgroundColorEven: t['--bg-sidebar'],
    attributeBackgroundColorOdd: t['--bg-surface'],
  };
}

export function extractMermaidCaption(source: string): {
  code: string;
  caption: string | null;
  source: string | null;
} {
  const lines = source.split('\n');
  let caption: string | null = null;
  let codePath: string | null = null;
  const kept: string[] = [];
  for (const line of lines) {
    const captionMatch = /^\s*%%\s*caption:\s*(.+)\s*$/.exec(line);
    if (captionMatch && caption === null) {
      caption = captionMatch[1];
      continue;
    }
    const sourceMatch = /^\s*%%\s*source:\s*(.+)\s*$/.exec(line);
    if (sourceMatch && codePath === null) {
      codePath = sourceMatch[1];
      continue;
    }
    kept.push(line);
  }
  return { code: kept.join('\n'), caption, source: codePath };
}

export function mermaidFigureKind(code: string): 'flow' | 'sequence' | 'state' {
  const first = code.split('\n').find((line) => line.trim() !== '' && !line.trim().startsWith('%%')) ?? '';
  if (/^\s*sequenceDiagram\b/.test(first)) return 'sequence';
  if (/^\s*stateDiagram/.test(first)) return 'state';
  return 'flow';
}

const HANDBOOK_COLOURS = ['hb1', 'hb2', 'hb3', 'hb4', 'hberror', 'hbdim'] as const;

export function mermaidColours(code: string): (typeof HANDBOOK_COLOURS)[number][] {
  const used = new Set<string>();
  for (const match of code.matchAll(/:::(\w+)/g)) used.add(match[1]);
  for (const match of code.matchAll(/^\s*class\s+[^\n]+?\s+(\w+)\s*;?\s*$/gm)) used.add(match[1]);
  return HANDBOOK_COLOURS.filter((colour) => used.has(colour));
}
