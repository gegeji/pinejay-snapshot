import { describe, expect, it } from 'vitest';

import {
  extractMermaidCaption,
  handbookMermaidThemeVariables,
  mermaidColours,
  mermaidFigureKind,
} from './mermaidTheme';

describe('extractMermaidCaption', () => {
  it('pulls a %% caption: comment out of the fence and strips it', () => {
    const source = 'graph LR\n%% caption: host 与 container 的分工\nA[host] --> B[container]';
    expect(extractMermaidCaption(source)).toEqual({
      code: 'graph LR\nA[host] --> B[container]',
      caption: 'host 与 container 的分工',
      source: null,
    });
  });

  it('keeps sources without a caption untouched', () => {
    const source = 'graph LR\nA --> B';
    expect(extractMermaidCaption(source)).toEqual({ code: source, caption: null, source: null });
  });

  it('takes only the first caption and leaves ordinary %% comments alone', () => {
    const source = '%% caption: 第一条\ngraph LR\n%% just a note\n%% caption: 第二条\nA --> B';
    const result = extractMermaidCaption(source);
    expect(result.caption).toBe('第一条');
    expect(result.code).toContain('%% just a note');
    expect(result.code).toContain('%% caption: 第二条');
  });
});

describe('mermaid figure metadata', () => {
  it('takes the first %% source: line as the code path and strips it', () => {
    const result = extractMermaidCaption('%% caption: 图注\n%% source: src/core/router.ts\nflowchart LR\nA --> B');
    expect(result).toEqual({ code: 'flowchart LR\nA --> B', caption: '图注', source: 'src/core/router.ts' });
  });

  it('reads the figure kind from the diagram type', () => {
    expect(mermaidFigureKind('%% note\nsequenceDiagram\nA->>B: hi')).toBe('sequence');
    expect(mermaidFigureKind('stateDiagram-v2\n[*] --> a')).toBe('state');
    expect(mermaidFigureKind('flowchart LR\nA --> B')).toBe('flow');
  });

  it('lists only the handbook colour classes the diagram uses, in a fixed order', () => {
    const code = 'flowchart LR\na["x"]:::hb4 --> b:::hb1\nc:::other\nclass d,e hberror';
    expect(mermaidColours(code)).toEqual(['hb1', 'hb4', 'hberror']);
  });
});

describe('handbookMermaidThemeVariables', () => {
  it('builds every value from the token surface — no raw hex baked into the page', () => {
    const vars = handbookMermaidThemeVariables();
    expect(vars.fontFamily).toContain('Inter');
    for (const key of ['primaryColor', 'lineColor', 'clusterBkg', 'pie1', 'actorBkg']) {
      expect(vars).toHaveProperty(key);
      expect(/^#[0-9a-f]{3,8}$/i.test(vars[key])).toBe(false);
    }
  });
});
