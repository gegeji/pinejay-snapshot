import { describe, expect, it } from 'vitest';

import type { CoursePathEntry, CourseStage, LearnedSectionEdge, LearnedSectionSummary } from '../../hooks/useCourses';
import { layoutCourseGraph, MAP_OPTIONS, STRIP_OPTIONS } from './courseGraph';

const path: CoursePathEntry[] = ['a', 'b', 'c', 'd'].map((id) => ({ id, label: id, description: null, concepts: [] }));
const stage = (id: string, ordinal: number, moduleCount: number): CourseStage => ({
  id,
  stageKey: id,
  ordinal,
  title: id,
  status: 'active',
  entryKind: 'initial',
  exitKind: null,
  purpose: '',
  outcomeCount: 0,
  moduleCount,
  transitionReason: null,
  startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: null,
});
const oneStage = [stage('s1', 1, 4)];

function section(
  id: string,
  ordinal: number,
  lane: number,
  pathEntryId: string | null,
  label?: string,
): LearnedSectionSummary {
  return {
    id,
    ordinal,
    sessionId: 's',
    sourceMessageId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    summary: `summary ${id}`,
    deliveryKind: null,
    navigationEvent: null,
    lane,
    goalIds: [],
    relatedConcepts: [],
    pathEntryId,
    pathEntryLabel: pathEntryId,
    branchLabel: label ?? (lane > 0 ? `q-${id}` : null),
    conversationTurnCount: 2,
    assessmentStatus: 'not_recorded',
  };
}
const edge = (source: string, target: string, kind: LearnedSectionEdge['kind']): LearnedSectionEdge => ({
  id: `${kind}:${source}:${target}`,
  source,
  target,
  kind,
});

const sections = [
  section('m1', 1, 0, 'a'),
  section('m2', 2, 0, 'a'),
  section('d1', 3, 1, 'a'),
  section('d2', 4, 1, 'a'),
  section('n1', 5, 2, 'a'),
  section('d3', 6, 1, 'a'),
  section('e1', 7, 1, 'a'),
  section('m3', 8, 0, 'a'),
  section('m4', 9, 0, 'b'),
  section('m5', 10, 0, 'b'),
];
const edges = [
  edge('m1', 'm2', 'main'),
  edge('m2', 'd1', 'detour'),
  edge('d1', 'd2', 'detour'),
  edge('d2', 'n1', 'detour'),
  edge('d2', 'd3', 'detour'),
  edge('n1', 'd3', 'return'),
  edge('m2', 'e1', 'detour'),
  edge('d3', 'm3', 'return'),
  edge('e1', 'm3', 'return'),
  edge('m2', 'm3', 'main'),
  edge('m3', 'm4', 'main'),
  edge('m4', 'm5', 'main'),
];

describe('layoutCourseGraph', () => {
  const layout = layoutCourseGraph(sections, edges, path, oneStage, 'b', 'm5');

  it('draws one point per main-path lesson at a fixed spacing, and one hollow point for a module not taught', () => {
    const [a, b, c] = layout.modules;
    expect(a.nodes.map((n) => n.id)).toEqual(['m1', 'm2', 'm3']);
    expect(b.nodes.map((n) => n.id)).toEqual(['m4', 'm5']);
    expect(c.nodes).toHaveLength(1);
    expect(c.nodes[0].section).toBeNull();
    expect(layout.modules[3].nodes[0].section).toBeNull();
    expect(b.nodes[1].u - b.nodes[0].u).toBe(MAP_OPTIONS.pointGap);
  });

  it('groups lessons into a band per module, with their counts and the current one active', () => {
    expect(layout.modules.map((m) => [m.entry.id, m.count, m.state])).toEqual([
      ['a', 3, 'past'],
      ['b', 2, 'active'],
      ['c', 0, 'future'],
      ['d', 0, 'future'],
    ]);
    const [a, b] = layout.modules;
    expect(a.end).toBe(b.start);
    expect(a.nodes.every((n) => n.u > a.start && n.u < a.end)).toBe(true);
  });

  it('names stages only when the course has several', () => {
    expect(layout.hasStages).toBe(false);
    const several = layoutCourseGraph(sections, edges, path, [stage('s1', 1, 2), stage('s2', 2, 2)], 'b', 'm5');
    expect(several.hasStages).toBe(true);
    expect(several.modules.map((m) => m.stageStart)).toEqual([true, false, true, false]);
  });

  it('draws consecutive lessons of one detour as one chain on one arc between the anchor and the next point', () => {
    const chain = layout.loops.find((l) => l.id === 'loop:d1')!;
    const [m1, m2, m3] = layout.modules[0].nodes;
    expect(chain.nodes.map((n) => n.id)).toEqual(['d1', 'd2', 'd3']);
    expect(new Set(chain.nodes.map((n) => n.v)).size).toBe(1);
    expect(chain.from).toEqual({ u: m2.u, v: 0 });
    expect(chain.to).toEqual({ u: m3.u, v: 0 });
    expect(chain.nodes.every((n) => n.u > m2.u && n.u < m3.u)).toBe(true);
    expect(m1.u).toBeLessThan(m2.u);
    expect(chain.label).toMatchObject({ text: 'q-d1', count: 3 });
  });

  it('makes room on the main path for the arc, spaced like the arc dots', () => {
    const [, m2, m3] = layout.modules[0].nodes;
    expect(m3.u - m2.u).toBeGreaterThanOrEqual(4 * MAP_OPTIONS.loopGap);
    const chain = layout.loops.find((l) => l.id === 'loop:d1')!;
    expect(chain.nodes[1].u - chain.nodes[0].u).toBeGreaterThanOrEqual(MAP_OPTIONS.loopGap);
  });

  it('stacks detours that leave the same lesson on levels, each keeping its label inside its own span', () => {
    const first = layout.loops.find((l) => l.id === 'loop:d1')!;
    const second = layout.loops.find((l) => l.id === 'loop:e1')!;
    expect([first.level, second.level]).toEqual([0, 1]);
    expect(second.nodes[0].v).toBeGreaterThan(first.nodes[0].v);
    for (const loop of [first, second]) {
      expect(loop.label.left).toBeGreaterThanOrEqual(loop.from.u);
      expect(loop.label.right).toBeLessThanOrEqual(loop.to!.u);
    }
  });

  it('hangs a nested detour one level higher, and keeps the parent name clear of it', () => {
    const outer = layout.loops.find((l) => l.id === 'loop:d1')!;
    const inner = layout.loops.find((l) => l.depth === 2)!;
    const parent = outer.nodes[1];
    expect(inner.from).toEqual({ u: parent.u, v: parent.v });
    expect(inner.nodes[0].v).toBeGreaterThan(parent.v);
    expect(inner.nodes.map((n) => n.id)).toEqual(['n1']);
    expect(outer.label.align).toBe('right');
    expect(outer.label.right).toBeLessThan(parent.u);
  });

  it('keeps the arc open while the last lesson is a detour lesson, ringing it', () => {
    const open = layoutCourseGraph(sections.slice(0, 4), edges.slice(0, 3), path, oneStage, 'a', 'd2');
    expect(open.loops[0].to).toBeNull();
    expect(open.currentNode?.id).toBe('d2');
    expect(open.currentModuleIndex).toBe(0);
  });

  it('lists lessons with no module apart, and the detours hanging from them', () => {
    const extra = [section('x1', 11, 0, null), section('x2', 12, 1, null), section('x3', 13, 0, 'zzz')];
    const more = layoutCourseGraph(
      [...sections, ...extra],
      [...edges, edge('x1', 'x2', 'detour')],
      path,
      oneStage,
      'b',
      'x3',
    );
    expect(more.unmapped.map((s) => s.id)).toEqual(['x1', 'x2', 'x3']);
    expect(more.modules.flatMap((m) => m.nodes).filter((n) => n.section)).toHaveLength(5);
  });

  it('rings the module the stored position names when the newest lesson has no module', () => {
    const extra = [section('x1', 11, 0, null)];
    const more = layoutCourseGraph([...sections, ...extra], edges, path, oneStage, 'b', 'x1');
    expect(more.currentModuleIndex).toBe(1);
    expect(more.currentNode?.id).toBe('m5');
    expect(more.modules[1].state).toBe('active');
  });

  it('keeps the strip to the first level of detours', () => {
    const strip = layoutCourseGraph(sections, edges, path, oneStage, 'b', 'm5', STRIP_OPTIONS);
    expect(strip.loops.every((l) => l.depth === 1)).toBe(true);
    expect(strip.loops).toHaveLength(2);
  });

  it('lays out 70 and more points in one straight run', () => {
    const many = Array.from({ length: 75 }, (_, i) => section(`p${i}`, i + 1, 0, 'a'));
    const big = layoutCourseGraph(many, [], path, oneStage, 'a', 'p74');
    const nodes = big.modules[0].nodes;
    expect(nodes).toHaveLength(75);
    expect(nodes.at(-1)!.u - nodes[0].u).toBe(74 * MAP_OPTIONS.pointGap);
    expect(big.currentNode?.id).toBe('p74');
  });
});
