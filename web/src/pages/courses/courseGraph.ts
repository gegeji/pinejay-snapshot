import type { CoursePathEntry, CourseStage, LearnedSectionEdge, LearnedSectionSummary } from '../../hooks/useCourses';

export function stageForPathIndex(index: number, stages: readonly CourseStage[]): CourseStage | null {
  let first = 0;
  for (const stage of stages) {
    const last = first + stage.moduleCount;
    if (index >= first && index < last) return stage;
    first = last;
  }
  return stages.at(-1) ?? null;
}

export function canonicalMainPathEntries(mainPath: readonly CoursePathEntry[]): CoursePathEntry[] {
  const seen = new Set<string>();
  return mainPath.filter((entry) => {
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
}

export interface GraphNode {
  id: string;
  kind: 'main' | 'detour';
  section: LearnedSectionSummary | null;
  u: number;
  v: number;
  depth: number;
  moduleIndex: number;
  chainIndex: number;
}

export interface GraphLabel {
  text: string | null;
  count: number;
  left: number;
  right: number;
  v: number;
  align: 'center' | 'right';
}

export interface GraphLoop {
  id: string;
  depth: number;
  nodes: GraphNode[];
  from: { u: number; v: number };
  to: { u: number; v: number } | null;
  level: number;
  moduleIndex: number;
  label: GraphLabel;
}

export interface GraphModule {
  index: number;
  entry: CoursePathEntry;
  stage: CourseStage | null;
  stageStart: boolean;
  start: number;
  end: number;
  count: number;
  nodes: GraphNode[];
  state: 'past' | 'active' | 'future';
}

export interface GraphLayout {
  modules: GraphModule[];
  loops: GraphLoop[];
  hasStages: boolean;
  length: number;
  rise: number;
  currentNode: GraphNode | null;
  currentModuleIndex: number;
  nodeBySection: Map<string, GraphNode>;
  unmapped: LearnedSectionSummary[];
  traveledUntil: number;
}

export interface GraphOptions {
  pointGap: number;
  bandPad: number;
  minBand: number;
  loopGap: number;
  minSpan: number;
  rise: number;
  levelStep: number;
  nestedRise: number;
  nestedGap: number;
  nestedStep: number;
  lead: number;
  maxDepth: number;
}

export const MAP_OPTIONS: GraphOptions = {
  pointGap: 22,
  bandPad: 16,
  minBand: 96,
  loopGap: 32,
  minSpan: 120,
  rise: 56,
  levelStep: 34,
  nestedRise: 50,
  nestedGap: 22,
  nestedStep: 34,
  lead: 40,
  maxDepth: 6,
};

export const NARROW_MAP_OPTIONS: GraphOptions = {
  ...MAP_OPTIONS,
  minBand: 84,
  minSpan: 100,
  rise: 52,
  levelStep: 30,
  nestedRise: 44,
  nestedStep: 30,
};

export const STRIP_OPTIONS: GraphOptions = {
  pointGap: 7,
  bandPad: 5,
  minBand: 14,
  loopGap: 7,
  minSpan: 22,
  rise: 14,
  levelStep: 5,
  nestedRise: 0,
  nestedGap: 0,
  nestedStep: 0,
  lead: 14,
  maxDepth: 1,
};

interface Chain {
  id: string;
  depth: number;
  sections: LearnedSectionSummary[];
  parent: LearnedSectionSummary | null;
}

export function layoutCourseGraph(
  sections: readonly LearnedSectionSummary[],
  edges: readonly LearnedSectionEdge[],
  mainPath: readonly CoursePathEntry[],
  stages: readonly CourseStage[],
  currentPathEntryId: string | null,
  currentSectionId: string | null,
  options: GraphOptions = MAP_OPTIONS,
): GraphLayout {
  const entries = canonicalMainPathEntries(mainPath);
  const entryIndex = new Map(entries.map((entry, index) => [entry.id, index]));
  const ordered = [...sections].sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id));
  const byId = new Map(ordered.map((section) => [section.id, section]));
  const incoming = new Map<string, LearnedSectionEdge>();
  for (const edge of edges) if (!incoming.has(edge.target)) incoming.set(edge.target, edge);

  const moduleOf = (section: LearnedSectionSummary): number | undefined =>
    section.pathEntryId ? entryIndex.get(section.pathEntryId) : undefined;

  const mainByModule: LearnedSectionSummary[][] = entries.map(() => []);
  const unmappedIds = new Set<string>();
  for (const section of ordered) {
    if (section.lane !== 0) continue;
    const index = moduleOf(section);
    if (index === undefined) unmappedIds.add(section.id);
    else mainByModule[index].push(section);
  }

  const chains: Chain[] = [];
  const chainOf = new Map<string, Chain>();
  const lastMainBefore = (section: LearnedSectionSummary): LearnedSectionSummary | null => {
    const index = moduleOf(section);
    const list = index === undefined ? [] : mainByModule[index];
    return [...list].reverse().find((candidate) => candidate.ordinal < section.ordinal) ?? null;
  };
  for (const section of ordered) {
    if (section.lane === 0) continue;
    const edge = incoming.get(section.id);
    const source = edge ? byId.get(edge.source) : undefined;
    const same = source && source.lane === section.lane ? chainOf.get(source.id) : undefined;
    if (same) {
      same.sections.push(section);
      chainOf.set(section.id, same);
      continue;
    }
    const chain: Chain = {
      id: `loop:${section.id}`,
      depth: section.lane,
      sections: [section],
      parent: source && source.lane < section.lane ? source : lastMainBefore(section),
    };
    chains.push(chain);
    chainOf.set(section.id, chain);
  }

  const anchorOf = (chain: Chain): LearnedSectionSummary | null => {
    const seen = new Set<string>();
    let walk: Chain | undefined = chain;
    while (walk && !seen.has(walk.id)) {
      seen.add(walk.id);
      const parent: LearnedSectionSummary | null = walk.parent;
      if (!parent) return null;
      if (parent.lane === 0) return moduleOf(parent) === undefined ? null : parent;
      walk = chainOf.get(parent.id);
    }
    return null;
  };
  const drawnChains = chains.filter((chain) => anchorOf(chain) !== null);
  const drawnSection = new Set(drawnChains.flatMap((chain) => chain.sections.map((s) => s.id)));
  for (const chain of chains) for (const s of chain.sections) if (!drawnSection.has(s.id)) unmappedIds.add(s.id);

  const topByAnchor = new Map<string, Chain[]>();
  for (const chain of drawnChains) {
    if (chain.parent?.lane !== 0) continue;
    const list = topByAnchor.get(chain.parent.id) ?? [];
    list.push(chain);
    topByAnchor.set(chain.parent.id, list);
  }
  const roomAfter = (anchorId: string): number => {
    const group = topByAnchor.get(anchorId);
    if (!group) return options.pointGap;
    return Math.max(
      options.pointGap,
      ...group.map((chain) => Math.max(options.minSpan, (chain.sections.length + 1) * options.loopGap)),
    );
  };

  const nodeBySection = new Map<string, GraphNode>();
  const modules: GraphModule[] = [];
  const mainNodes: GraphNode[] = [];
  let cursor = options.lead;
  entries.forEach((entry, index) => {
    const lessons = mainByModule[index];
    const stage = stageForPathIndex(index, stages);
    const previousStage = index > 0 ? stageForPathIndex(index - 1, stages) : null;
    const start = index === 0 ? 0 : cursor;
    const nodes: GraphNode[] = [];
    let end: number;
    if (lessons.length === 0) {
      end = start + options.minBand;
      nodes.push({
        id: `path:${entry.id}`,
        kind: 'main',
        section: null,
        u: start + options.minBand / 2,
        v: 0,
        depth: 0,
        moduleIndex: index,
        chainIndex: 0,
      });
    } else {
      let u = start + options.bandPad;
      lessons.forEach((section, j) => {
        if (j > 0) u += roomAfter(lessons[j - 1].id);
        const node: GraphNode = {
          id: section.id,
          kind: 'main',
          section,
          u,
          v: 0,
          depth: 0,
          moduleIndex: index,
          chainIndex: 0,
        };
        nodes.push(node);
        nodeBySection.set(section.id, node);
      });
      const last = nodes[nodes.length - 1];
      const extra = roomAfter(lessons[lessons.length - 1].id) - options.pointGap;
      end = Math.max(start + options.minBand, last.u + options.bandPad + extra);
    }
    mainNodes.push(...nodes);
    modules.push({
      index,
      entry,
      stage,
      stageStart: index === 0 || stage?.id !== previousStage?.id,
      start,
      end,
      count: lessons.length,
      nodes,
      state: 'future',
    });
    cursor = end;
  });
  const length = cursor + options.lead;

  const loops: GraphLoop[] = [];
  const newest = ordered.length > 0 ? ordered[ordered.length - 1] : null;
  const labelOf = (chain: Chain) => chain.sections.find((s) => s.branchLabel)?.branchLabel ?? null;
  for (const [anchorId, group] of topByAnchor) {
    const anchor = nodeBySection.get(anchorId);
    if (!anchor) continue;
    const next = mainNodes[mainNodes.indexOf(anchor) + 1] ?? null;
    const span = next ? next.u - anchor.u : roomAfter(anchorId);
    group.forEach((chain, level) => {
      const v = options.rise + level * options.levelStep;
      const nodes = chain.sections.map((section, t) => {
        const node: GraphNode = {
          id: section.id,
          kind: 'detour',
          section,
          u: anchor.u + (span * (t + 1)) / (chain.sections.length + 1),
          v,
          depth: 1,
          moduleIndex: anchor.moduleIndex,
          chainIndex: t,
        };
        nodeBySection.set(section.id, node);
        return node;
      });
      loops.push({
        id: chain.id,
        depth: 1,
        nodes,
        from: { u: anchor.u, v: 0 },
        to: next ? { u: next.u, v: 0 } : null,
        level,
        moduleIndex: anchor.moduleIndex,
        label: {
          text: labelOf(chain),
          count: chain.sections.length,
          left: anchor.u + 6,
          right: anchor.u + span - 6,
          v: v + 6,
          align: 'center',
        },
      });
    });
  }

  const nested = drawnChains.filter(
    (chain) => chain.parent && chain.parent.lane > 0 && chain.depth <= options.maxDepth,
  );
  nested.sort((a, b) => a.depth - b.depth);
  const siblings = new Map<string, number>();
  for (const chain of nested) {
    const parent = chain.parent ? nodeBySection.get(chain.parent.id) : undefined;
    if (!parent) continue;
    const k = siblings.get(parent.id) ?? 0;
    siblings.set(parent.id, k + 1);
    const v = parent.v + options.nestedRise + options.nestedStep * k;
    const nodes = chain.sections.map((section, t) => {
      const node: GraphNode = {
        id: section.id,
        kind: 'detour',
        section,
        u: parent.u + options.nestedGap * (t + 1),
        v,
        depth: chain.depth,
        moduleIndex: parent.moduleIndex,
        chainIndex: t,
      };
      nodeBySection.set(section.id, node);
      return node;
    });
    loops.push({
      id: chain.id,
      depth: chain.depth,
      nodes,
      from: { u: parent.u, v: parent.v },
      to: { u: parent.u + 6, v: parent.v + 6 },
      level: k,
      moduleIndex: parent.moduleIndex,
      label: {
        text: labelOf(chain),
        count: chain.sections.length,
        left: parent.u + 6,
        right: nodes[nodes.length - 1].u + options.nestedGap,
        v: v + 6,
        align: 'center',
      },
    });
  }
  for (const loop of loops) {
    const children = loops.filter(
      (other) => other.depth === loop.depth + 1 && loop.nodes.some((n) => n.u === other.from.u && n.v === other.from.v),
    );
    if (children.length === 0) continue;
    const firstParent = Math.min(...children.map((other) => other.from.u));
    loop.label = { ...loop.label, right: Math.max(loop.label.left + 40, firstParent - 10), align: 'right' };
  }
  if (newest && newest.lane > 0) {
    const open = loops.find((loop) => loop.nodes.some((node) => node.id === newest.id));
    if (open) open.to = null;
  }

  const ringed = currentSectionId ? nodeBySection.get(currentSectionId) : undefined;
  const positionModule = currentPathEntryId ? entryIndex.get(currentPathEntryId) : undefined;
  let currentNode: GraphNode | null = ringed ?? null;
  if (!currentNode && positionModule !== undefined) {
    const nodes = modules[positionModule].nodes;
    currentNode = [...nodes].reverse().find((node) => node.section) ?? nodes[0] ?? null;
  }
  const currentModuleIndex = currentNode ? currentNode.moduleIndex : -1;
  for (const module of modules) {
    module.state =
      currentModuleIndex < 0
        ? module.count > 0
          ? 'past'
          : 'future'
        : module.index === currentModuleIndex
          ? 'active'
          : module.index < currentModuleIndex
            ? 'past'
            : 'future';
  }
  const lastTaught = [...mainNodes].reverse().find((node) => node.section);
  const ringLoop =
    currentNode && currentNode.kind === 'detour' ? loops.find((l) => l.nodes.includes(currentNode)) : null;
  const ringU = currentNode ? (ringLoop ? ringLoop.from.u : currentNode.u) : null;

  const topV = Math.max(0, ...loops.flatMap((loop) => loop.nodes.map((node) => node.v)));
  return {
    modules,
    loops,
    hasStages: new Set(entries.map((_, i) => stageForPathIndex(i, stages)?.id)).size > 1,
    length,
    rise: topV + (topV > 0 ? 30 : 0),
    currentNode,
    currentModuleIndex,
    nodeBySection,
    unmapped: ordered.filter((section) => unmappedIds.has(section.id)),
    traveledUntil: ringU ?? lastTaught?.u ?? 0,
  };
}
