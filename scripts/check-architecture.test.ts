import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  PRODUCTION_TYPESCRIPT_ROOTS,
  baseRenameTranslator,
  buildArchitectureSnapshot,
  commentOnlyChange,
  createArchitectureBaseline,
  evaluateMcpCrossProcessContracts,
  evaluateArchitecture,
  indexFileSystem,
  parseHarnessLimits,
  isProductionTypeScript,
  parseOwnership,
  runArchitectureCheck,
  serializeArchitectureBaseline,
  type ArchitectureSnapshot,
  type ComponentLayer,
  type HarnessLimits,
  type ImportBaseline,
  type OwnershipConfig,
} from '../src/shared/workflow/architecture-check.js';
import { gitPreCommit } from '../src/shared/workflow/commands.js';

const noHarnessLimits = JSON.stringify({
  version: 1,
  lineLimits: [],
  featureMarkers: { files: [], patterns: [] },
  directConfig: { roots: [], sources: [] },
});

const emptyBaseline: ImportBaseline = {
  version: 1,
  unmappedFiles: [],
  violations: [],
  unclassifiedEdges: [],
  dynamicLoadSites: [],
  skillMirrorDrift: [],
};

function ownership(overrides: Partial<OwnershipConfig> = {}): OwnershipConfig {
  return {
    version: 1,
    components: [
      {
        id: 'a',
        layer: 'shared',
        files: ['src/a.ts'],
        directories: [],
        mayImport: [],
        designSensitive: ['src/a.ts'],
        spec: 'docs/design/a.md',
      },
      {
        id: 'b',
        layer: 'shared',
        files: ['src/b.ts'],
        directories: [],
        mayImport: [],
        designSensitive: [],
        spec: 'docs/design/b.md',
      },
    ],
    sharedInterfaces: [],
    ...overrides,
  };
}

function snapshot(overrides: Partial<ArchitectureSnapshot> = {}): ArchitectureSnapshot {
  return {
    productionFiles: ['src/a.ts', 'src/b.ts'],
    edges: [],
    dynamicLoadSites: [],
    skillMirrorDrift: [],
    unparsedFiles: [],
    ...overrides,
  };
}

function issueCodes(result: ReturnType<typeof evaluateArchitecture>): string[] {
  return result.issues.map((entry) => entry.code);
}

function baseline(overrides: Partial<ImportBaseline> = {}): ImportBaseline {
  return { ...emptyBaseline, ...overrides };
}

describe('MCP cross-process contracts', () => {
  const entry = 'container/agent-runner/src/shared/mcp-tools/index.ts';

  it('follows wrapper imports and rejects parent AsyncLocalStorage in the MCP subprocess closure', () => {
    const sources = new Map([
      [entry, "import './wrapper.js';"],
      [
        'container/agent-runner/src/shared/mcp-tools/wrapper.ts',
        "import { currentTaskContext } from '../diagnostic/task-context.js';",
      ],
      [
        'container/agent-runner/src/core/diagnostic/task-context.ts',
        "// @mcp-parent-only\nimport { AsyncLocalStorage } from 'node:async_hooks';\nconst storage = new AsyncLocalStorage();\nexport const currentTaskContext = () => storage.getStore();",
      ],
    ]);
    const issues = evaluateMcpCrossProcessContracts(
      snapshot({
        productionFiles: [...sources.keys()],
        edges: [
          {
            from: entry,
            to: 'container/agent-runner/src/shared/mcp-tools/wrapper.ts',
            kind: 'side-effect',
            symbols: [],
          },
          {
            from: 'container/agent-runner/src/shared/mcp-tools/wrapper.ts',
            to: 'container/agent-runner/src/core/diagnostic/task-context.ts',
            kind: 'value',
            symbols: ['currentTaskContext'],
          },
        ],
      }),
      (file) => sources.get(file) ?? null,
    );
    expect(issues).toEqual([expect.objectContaining({ code: 'mcp-cross-process-parent-only-context' })]);
  });

  it('rejects a parent-only module that carries cross-process receipt state', () => {
    const receiptState = 'container/agent-runner/src/shared/mcp-tools/receipt-state.ts';
    const issues = evaluateMcpCrossProcessContracts(
      snapshot({
        productionFiles: [entry, receiptState],
        edges: [{ from: entry, to: receiptState, kind: 'side-effect', symbols: [] }],
      }),
      (file) =>
        file === entry
          ? "import './receipt-state.js';"
          : file === receiptState
            ? '// @mcp-parent-only\nconst receipts = new Map();'
            : null,
    );
    expect(issues).toEqual([expect.objectContaining({ code: 'mcp-cross-process-parent-only-context' })]);
  });

  it('allows child-only tool registries and caches', () => {
    const registry = 'container/agent-runner/src/shared/mcp-tools/registry.ts';
    const issues = evaluateMcpCrossProcessContracts(
      snapshot({
        productionFiles: [entry, registry],
        edges: [{ from: entry, to: registry, kind: 'side-effect', symbols: [] }],
      }),
      (file) => (file === entry ? "import './registry.js';" : file === registry ? 'const toolMap = new Map();' : null),
    );
    expect(issues).toEqual([]);
  });
});

describe('production TypeScript enumeration', () => {
  it('covers every declared production tree', () => {
    expect(PRODUCTION_TYPESCRIPT_ROOTS).toEqual([
      '.agents/skills/',
      '.claude/skills/',
      'src/',
      'web/src/',
      'container/agent-runner/src/',
      'container/agent-runner/scripts/',
      'setup/',
      'scripts/',
    ]);
    for (const root of PRODUCTION_TYPESCRIPT_ROOTS) {
      expect(isProductionTypeScript(`${root}owned.ts`), root).toBe(true);
    }
  });

  it('explicitly excludes declarations, tests, fixtures, and generated-like files outside the roots', () => {
    for (const file of [
      'src/shared/types/example.d.ts',
      'web/src/panel.test.tsx',
      'container/agent-runner/src/__fixtures__/event.ts',
      'setup/migrate.spec.ts',
      'scripts/check.bench.ts',
      'generated/client.ts',
    ]) {
      expect(isProductionTypeScript(file), file).toBe(false);
    }
  });

  it('keeps generated-looking production paths visible until they are explicitly classified', () => {
    const generated = [
      'src/generated/client.ts',
      'web/src/__generated__/routes.ts',
      'scripts/schema.generated.ts',
      'src/rpc.gen.ts',
    ];
    for (const file of generated) expect(isProductionTypeScript(file), file).toBe(true);
    const result = evaluateArchitecture({
      snapshot: snapshot({ productionFiles: generated }),
      ownership: ownership({ components: [] }),
      baseline: emptyBaseline,
    });
    expect(result.unmappedFiles).toEqual([...generated].sort());
    expect(issueCodes(result)).toEqual([
      'new-unmapped-file',
      'new-unmapped-file',
      'new-unmapped-file',
      'new-unmapped-file',
    ]);
  });

  it('puts source from every unowned tree into unmappedFiles', () => {
    const productionFiles = PRODUCTION_TYPESCRIPT_ROOTS.map((root) => `${root}candidate.ts`);
    const result = evaluateArchitecture({
      snapshot: snapshot({ productionFiles }),
      ownership: ownership({ components: [] }),
      baseline: baseline({ unmappedFiles: productionFiles }),
    });
    expect(result.issues).toEqual([]);
    expect(result.unmappedFiles).toEqual([...productionFiles].sort());
  });
});

describe('architecture baseline enforcement', () => {
  it('blocks new unowned files and requires resolved entries to leave the exact baseline', () => {
    const current = snapshot({ productionFiles: ['src/a.ts', 'src/b.ts', 'src/new.ts'] });
    expect(
      issueCodes(evaluateArchitecture({ snapshot: current, ownership: ownership(), baseline: emptyBaseline })),
    ).toContain('new-unmapped-file');
    expect(
      issueCodes(
        evaluateArchitecture({
          snapshot: snapshot(),
          ownership: ownership(),
          baseline: baseline({ unmappedFiles: ['src/resolved.ts'] }),
        }),
      ),
    ).toContain('stale-unmapped-baseline');
  });

  it('blocks new reverse imports and stale exceptions, including replacement by a different edge', () => {
    const oldEdge = { from: 'src/a.ts', to: 'src/b.ts', kind: 'value' as const };
    const newEdge = { from: 'src/b.ts', to: 'src/a.ts', kind: 'value' as const };
    const result = evaluateArchitecture({
      snapshot: snapshot({ edges: [{ ...newEdge, symbols: ['replacement'] }] }),
      ownership: ownership(),
      baseline: baseline({ violations: [oldEdge] }),
    });
    expect(issueCodes(result)).toEqual(expect.arrayContaining(['new-reverse-import', 'stale-import-baseline']));
  });

  it('forbids both unmapped and reverse-import baseline growth', () => {
    const edge = { from: 'src/a.ts', to: 'src/b.ts', kind: 'value' as const };
    const result = evaluateArchitecture({
      snapshot: snapshot({
        productionFiles: ['src/a.ts', 'src/b.ts', 'src/new.ts'],
        edges: [{ ...edge, symbols: [] }],
      }),
      ownership: ownership(),
      baseline: baseline({ unmappedFiles: ['src/new.ts'], violations: [edge] }),
      baseBaseline: emptyBaseline,
    });
    expect(issueCodes(result)).toEqual(expect.arrayContaining(['unmapped-baseline-growth', 'import-baseline-growth']));
  });

  it('freezes every edge with an unmapped endpoint in all three directions', () => {
    const edges = [
      { from: 'src/a.ts', to: 'src/c.ts', kind: 'value' as const, symbols: [] },
      { from: 'src/c.ts', to: 'src/a.ts', kind: 'value' as const, symbols: [] },
      { from: 'src/c.ts', to: 'src/d.ts', kind: 'value' as const, symbols: [] },
    ];
    const unclassified = edges.map(({ symbols: _symbols, ...edge }) => edge);
    const current = snapshot({ productionFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'], edges });
    const added = evaluateArchitecture({
      snapshot: current,
      ownership: ownership(),
      baseline: baseline({ unmappedFiles: ['src/c.ts', 'src/d.ts'] }),
    });
    expect(issueCodes(added).filter((code) => code === 'new-unclassified-edge')).toHaveLength(3);

    const exact = baseline({ unmappedFiles: ['src/c.ts', 'src/d.ts'], unclassifiedEdges: unclassified });
    expect(evaluateArchitecture({ snapshot: current, ownership: ownership(), baseline: exact }).issues).toEqual([]);
    const removed = evaluateArchitecture({
      snapshot: snapshot({ productionFiles: current.productionFiles, edges: edges.slice(1) }),
      ownership: ownership(),
      baseline: exact,
    });
    expect(issueCodes(removed)).toContain('stale-unclassified-baseline');
    const grown = evaluateArchitecture({
      snapshot: current,
      ownership: ownership(),
      baseline: exact,
      baseBaseline: baseline({ unmappedFiles: ['src/c.ts', 'src/d.ts'] }),
    });
    expect(issueCodes(grown)).toContain('unclassified-baseline-growth');
  });

  it('freezes opaque dynamic load sites as an exact multiset', () => {
    const first = { from: 'src/a.ts', kind: 'dynamic-import' as const, expression: 'specifier', occurrence: 1 };
    const second = { ...first, occurrence: 2 };
    const current = snapshot({ dynamicLoadSites: [first, second] });
    expect(
      issueCodes(evaluateArchitecture({ snapshot: current, ownership: ownership(), baseline: emptyBaseline })).filter(
        (code) => code === 'new-dynamic-load-site',
      ),
    ).toHaveLength(2);
    const exact = baseline({ dynamicLoadSites: [first, second] });
    expect(evaluateArchitecture({ snapshot: current, ownership: ownership(), baseline: exact }).issues).toEqual([]);
    expect(
      issueCodes(
        evaluateArchitecture({
          snapshot: snapshot({ dynamicLoadSites: [second] }),
          ownership: ownership(),
          baseline: exact,
        }),
      ),
    ).toContain('stale-dynamic-load-baseline');
    expect(
      issueCodes(
        evaluateArchitecture({
          snapshot: current,
          ownership: ownership(),
          baseline: exact,
          baseBaseline: emptyBaseline,
        }),
      ),
    ).toContain('dynamic-load-baseline-growth');
  });

  it('blocks overlapping ownership and an unparsed production file', () => {
    const config = ownership();
    config.components.push({
      id: 'overlap',
      layer: 'shared',
      files: [],
      directories: ['src/'],
      mayImport: [],
      designSensitive: [],
      spec: 'docs/design/a.md',
    });
    const result = evaluateArchitecture({
      snapshot: snapshot({ unparsedFiles: ['src/a.ts'] }),
      ownership: config,
      baseline: emptyBaseline,
    });
    expect(issueCodes(result)).toEqual(expect.arrayContaining(['overlapping-ownership', 'unparsed-production-file']));
  });
});

describe('harness layers', () => {
  const coreFeatureEdge = { from: 'src/a.ts', to: 'src/b.ts', kind: 'value' as const };

  function layered(layers: [ComponentLayer, ComponentLayer], mayImport: string[] = []): OwnershipConfig {
    const config = ownership();
    config.components[0].layer = layers[0];
    config.components[0].mayImport = mayImport;
    config.components[1].layer = layers[1];
    return config;
  }

  it('rejects a new core-to-feature import even when mayImport or a shared interface lists it', () => {
    const graph = snapshot({ edges: [{ ...coreFeatureEdge, symbols: ['feature'] }] });
    const allowedByList = evaluateArchitecture({
      snapshot: graph,
      ownership: layered(['core', 'feature'], ['b']),
      baseline: emptyBaseline,
    });
    expect(issueCodes(allowedByList)).toEqual(['core-may-import-feature', 'new-reverse-import']);
    expect(allowedByList.coreFeatureEdges).toEqual([coreFeatureEdge]);

    const config = layered(['core', 'feature']);
    config.sharedInterfaces = [
      {
        id: 'feature-api',
        file: 'src/b.ts',
        symbols: ['feature'],
        owner: 'b',
        allowedConsumers: ['a'],
        spec: 'docs/design/b.md',
      },
    ];
    expect(issueCodes(evaluateArchitecture({ snapshot: graph, ownership: config, baseline: emptyBaseline }))).toEqual([
      'new-reverse-import',
    ]);
  });

  it('accepts a recorded core-to-feature edge and lets the baseline shrink once it is gone', () => {
    const recorded = baseline({ violations: [coreFeatureEdge] });
    const config = layered(['core', 'feature']);
    expect(
      evaluateArchitecture({
        snapshot: snapshot({ edges: [{ ...coreFeatureEdge, symbols: [] }] }),
        ownership: config,
        baseline: recorded,
        baseBaseline: recorded,
      }).issues,
    ).toEqual([]);
    expect(
      evaluateArchitecture({ snapshot: snapshot(), ownership: config, baseline: emptyBaseline, baseBaseline: recorded })
        .issues,
    ).toEqual([]);
    expect(
      issueCodes(
        evaluateArchitecture({ snapshot: snapshot(), ownership: config, baseline: recorded, baseBaseline: recorded }),
      ),
    ).toEqual(['stale-import-baseline']);
  });

  it('records an edge the base allowed as debt, but not one whose source file changed', () => {
    const graph = snapshot({ edges: [{ ...coreFeatureEdge, symbols: [] }] });
    const tightened = layered(['core', 'feature']);
    const baseOwnership = layered(['shared', 'shared'], ['b']);
    const recorded = baseline({ violations: [coreFeatureEdge] });
    const check = (changedFiles: string[]) =>
      issueCodes(
        evaluateArchitecture({
          snapshot: graph,
          ownership: tightened,
          baseline: recorded,
          baseBaseline: emptyBaseline,
          baseOwnership,
          changedFiles,
        }),
      );
    expect(check(['architecture/ownership.json'])).not.toContain('import-baseline-growth');
    expect(check(['src/a.ts'])).toContain('import-baseline-growth');
    expect(
      issueCodes(
        evaluateArchitecture({
          snapshot: graph,
          ownership: tightened,
          baseline: recorded,
          baseBaseline: emptyBaseline,
          baseOwnership: layered(['shared', 'shared']),
        }),
      ),
    ).toContain('import-baseline-growth');
  });

  it('allows feature-to-core and shared imports through mayImport', () => {
    const graph = snapshot({ edges: [{ ...coreFeatureEdge, symbols: [] }] });
    for (const layers of [
      ['feature', 'core'],
      ['core', 'shared'],
      ['shared', 'feature'],
    ] as [ComponentLayer, ComponentLayer][]) {
      expect(
        evaluateArchitecture({ snapshot: graph, ownership: layered(layers, ['b']), baseline: emptyBaseline }).issues,
        layers.join('->'),
      ).toEqual([]);
    }
  });

  it('requires every component to declare a known layer', () => {
    const config = ownership();
    config.components[1].layer = null;
    expect(
      issueCodes(evaluateArchitecture({ snapshot: snapshot(), ownership: config, baseline: emptyBaseline })),
    ).toEqual(['missing-component-layer']);
    const raw = (layer: unknown) =>
      JSON.stringify({
        version: 1,
        components: [
          { id: 'a', layer, files: [], directories: [], mayImport: [], designSensitive: [], spec: 'docs/design/a.md' },
        ],
        sharedInterfaces: [],
      });
    expect(parseOwnership(raw('core')).components[0].layer).toBe('core');
    expect(parseOwnership(raw(undefined)).components[0].layer).toBeNull();
    expect(() => parseOwnership(raw('plugin'))).toThrow('layer');
  });
});

describe('process entrypoints', () => {
  function withEntrypoint(directories: string[] = []): OwnershipConfig {
    const config = ownership();
    config.components[1] = { ...config.components[1], layer: 'entrypoint', directories, mayImport: ['a'] };
    return config;
  }

  it('lets an entrypoint import the code it starts, and refuses any production import of an entrypoint', () => {
    const intoCode = snapshot({ edges: [{ from: 'src/b.ts', to: 'src/a.ts', kind: 'value', symbols: ['run'] }] });
    expect(
      evaluateArchitecture({ snapshot: intoCode, ownership: withEntrypoint(), baseline: emptyBaseline }).issues,
    ).toEqual([]);
    const config = withEntrypoint();
    config.components[0].mayImport = ['b'];
    const intoEntrypoint = snapshot({ edges: [{ from: 'src/a.ts', to: 'src/b.ts', kind: 'type', symbols: ['Env'] }] });
    const result = evaluateArchitecture({ snapshot: intoEntrypoint, ownership: config, baseline: emptyBaseline });
    expect(issueCodes(result)).toEqual(['entrypoint-imported']);
    expect(result.issues[0].message).toContain('src/a.ts imports process entrypoint src/b.ts');
  });

  it('requires an entrypoint component to name its files', () => {
    expect(
      issueCodes(
        evaluateArchitecture({
          snapshot: snapshot(),
          ownership: withEntrypoint(['src/processes/']),
          baseline: emptyBaseline,
        }),
      ),
    ).toEqual(['entrypoint-directory']);
  });

  it("does not count an entrypoint's configuration reads as feature reads", () => {
    const config = withEntrypoint();
    const result = evaluateArchitecture({
      snapshot: snapshot(),
      ownership: config,
      baseline: emptyBaseline,
      fileText: (file) => (file === 'src/b.ts' ? 'export const home = process.env.HOME;\n' : ''),
      limits: parseHarnessLimits(
        JSON.stringify({
          version: 1,
          lineLimits: [],
          featureMarkers: { files: [], patterns: [] },
          directConfig: { roots: ['src/'], sources: [] },
        }),
      ),
    });
    expect(result.directConfigReads).toEqual([]);
    config.components[1].layer = 'feature';
    expect(
      evaluateArchitecture({
        snapshot: snapshot(),
        ownership: config,
        baseline: emptyBaseline,
        fileText: (file) => (file === 'src/b.ts' ? 'export const home = process.env.HOME;\n' : ''),
        limits: parseHarnessLimits(
          JSON.stringify({
            version: 1,
            lineLimits: [],
            featureMarkers: { files: [], patterns: [] },
            directConfig: { roots: ['src/'], sources: [] },
          }),
        ),
      }).directConfigReads,
    ).toEqual([{ from: 'src/b.ts', via: 'process.env', count: 1 }]);
  });
});

describe('copied code', () => {
  const body = (name: string) =>
    Array.from(
      { length: 12 },
      (_, index) =>
        `export function ${name}${index}(value: number): number {\n  const scaled = value * ${index + 2};\n  return scaled > 10 ? scaled - ${index} : scaled + ${index};\n}\n`,
    ).join('\n');

  function evaluateCopies(files: Record<string, string>) {
    return evaluateArchitecture({
      snapshot: snapshot(),
      ownership: ownership(),
      baseline: emptyBaseline,
      fileText: (file) => files[file] ?? '',
      trackedFiles: Object.keys(files),
    });
  }

  it('refuses a test that compares two copies, whatever tree it is in', () => {
    const result = evaluateCopies({
      'src/db/kinds-mirror.test.ts': '',
      'web/src/status-parity.test.tsx': '',
      'container/agent-runner/src/redact-parity.spec.ts': '',
      'src/db/parity-report.test.ts': '',
    });
    expect(result.issues.map((entry) => entry.message.split(' ')[0])).toEqual([
      'container/agent-runner/src/redact-parity.spec.ts',
      'src/db/kinds-mirror.test.ts',
      'web/src/status-parity.test.tsx',
    ]);
    expect(new Set(issueCodes(result))).toEqual(new Set(['copy-guard-test']));
  });

  it('refuses a sync script that names a source tree, but not one that copies other files', () => {
    const result = evaluateCopies({
      'scripts/sync-kinds.ts': "copyFileSync('src/db/kinds.ts', 'container/agent-runner/src/core/db/kinds.ts');\n",
      'scripts/sync-fonts.sh': 'rsync "$repo/fonts/" "$host:/usr/local/share/fonts/"\n',
      'scripts/sync-web.mjs': "cp('web/src/types.ts', 'out')\n",
    });
    expect(issueCodes(result)).toEqual(['code-sync-script', 'code-sync-script']);
    expect(result.issues.map((entry) => entry.message.split(' ')[0])).toEqual([
      'scripts/sync-kinds.ts',
      'scripts/sync-web.mjs',
    ]);
  });

  it('refuses the same code in two source trees, ignoring comments, layout and import paths', () => {
    const host = `import { a } from '../a.js';\n// host copy\n${body('scale')}`;
    const container = `import { a } from '@shared/a.js';\n/* container copy */\n${body('scale').replaceAll('\n', '\n\n')}`;
    const result = evaluateCopies({
      'src/shared/util/scale.ts': host,
      'container/agent-runner/src/core/util/scale.ts': container,
    });
    expect(issueCodes(result)).toEqual(['duplicate-source']);
    expect(result.duplicateSources).toEqual([
      { files: ['container/agent-runner/src/core/util/scale.ts', 'src/shared/util/scale.ts'], similarity: 1 },
    ]);
  });

  it('catches a near copy within one tree and in tests, and leaves different or small files alone', () => {
    const edited = body('scale').replace('value * 2', 'value * 3');
    expect(
      evaluateCopies({ 'src/a/scale.test.ts': body('scale'), 'web/src/scale.test.ts': edited }).duplicateSources,
    ).toHaveLength(1);
    expect(evaluateCopies({ 'src/a/scale.ts': body('scale'), 'src/b/grow.ts': body('grow') }).issues).toEqual([]);
    const small = 'export const LIMIT = 3;\nexport function twice(x: number) { return x * 2; }\n';
    expect(evaluateCopies({ 'src/a/small.ts': small, 'web/src/small.ts': small }).issues).toEqual([]);
    expect(
      evaluateCopies({ 'docs/a.ts': body('scale'), 'src/a/scale.ts': body('scale'), 'src/a/scale.d.ts': body('scale') })
        .issues,
    ).toEqual([]);
  });
});

describe('harness limits', () => {
  function limits(overrides: Partial<HarnessLimits> = {}): HarnessLimits {
    return {
      version: 1,
      lineLimits: [],
      featureMarkers: { files: [], patterns: [] },
      directConfig: { roots: [], sources: [] },
      ...overrides,
    };
  }

  function lines(count: number): string {
    return 'export {};\n'.repeat(count);
  }

  function evaluate(args: {
    texts: Record<string, string>;
    limits: HarnessLimits;
    baseLimits?: HarnessLimits | null;
    ownership?: OwnershipConfig;
    edges?: ArchitectureSnapshot['edges'];
    baseline?: ImportBaseline;
    baseBaseline?: ImportBaseline;
  }) {
    return evaluateArchitecture({
      snapshot: snapshot({ productionFiles: Object.keys(args.texts).sort(), edges: args.edges ?? [] }),
      ownership: args.ownership ?? ownership(),
      baseline: args.baseline ?? emptyBaseline,
      baseBaseline: args.baseBaseline,
      fileText: (file) => args.texts[file] ?? null,
      limits: args.limits,
      baseLimits: args.baseLimits,
    });
  }

  const limited = (maxLines: number, targetMaxLines = 2) =>
    limits({ lineLimits: [{ file: 'src/a.ts', maxLines, targetMaxLines }] });

  it('fails a core file over its line limit and passes at the limit', () => {
    const texts = { 'src/a.ts': lines(5), 'src/b.ts': '' };
    expect(issueCodes(evaluate({ texts, limits: limited(4) }))).toEqual(['line-limit-exceeded']);
    expect(evaluate({ texts, limits: limited(5) }).issues).toEqual([]);
    expect(issueCodes(evaluate({ texts: { 'src/b.ts': '' }, limits: limited(5) }))).toEqual([
      'line-limit-missing-file',
    ]);
  });

  it('lets a line limit go down but never up or away while the file exists', () => {
    const texts = { 'src/a.ts': lines(3), 'src/b.ts': '' };
    expect(evaluate({ texts, limits: limited(4), baseLimits: limited(5) }).issues).toEqual([]);
    expect(issueCodes(evaluate({ texts, limits: limited(6), baseLimits: limited(5) }))).toEqual(['line-limit-growth']);
    expect(issueCodes(evaluate({ texts, limits: limited(5, 3), baseLimits: limited(5) }))).toEqual([
      'line-limit-growth',
    ]);
    expect(issueCodes(evaluate({ texts, limits: limits(), baseLimits: limited(5) }))).toEqual(['line-limit-removed']);
    expect(() => parseHarnessLimits(JSON.stringify({ ...limited(5, 6) }))).toThrow('targetMaxLines');
  });

  const markers = limits({ featureMarkers: { files: ['src/a.ts'], patterns: ['[Nn]mem', 'TTS'] } });

  it('counts feature markers on code lines only and freezes the count', () => {
    const texts = {
      'src/a.ts': '// nmem in a comment\n * TTS in a doc comment\nconst nmem = 1; // TTS\nconst TTS = nmem;\n',
      'src/b.ts': 'const nmem = 1;\n',
    };
    const result = evaluate({ texts, limits: markers });
    expect(result.featureMarkerCounts).toEqual([{ file: 'src/a.ts', count: 2 }]);
    expect(issueCodes(result)).toEqual(['new-feature-marker']);
    const recorded = baseline({ featureMarkerCounts: [{ file: 'src/a.ts', count: 2 }] });
    expect(evaluate({ texts, limits: markers, baseline: recorded, baseBaseline: recorded }).issues).toEqual([]);
    const fewer = { ...texts, 'src/a.ts': 'const nmem = 1;\n' };
    expect(issueCodes(evaluate({ texts: fewer, limits: markers, baseline: recorded }))).toEqual([
      'stale-feature-marker-baseline',
    ]);
    const lowered = baseline({ featureMarkerCounts: [{ file: 'src/a.ts', count: 1 }] });
    expect(evaluate({ texts: fewer, limits: markers, baseline: lowered, baseBaseline: recorded }).issues).toEqual([]);
    expect(issueCodes(evaluate({ texts, limits: markers, baseline: recorded, baseBaseline: lowered }))).toEqual([
      'feature-marker-baseline-growth',
    ]);
  });

  it('does not let the marker policy drop a pattern or a file that still exists', () => {
    const texts = { 'src/a.ts': '', 'src/b.ts': '' };
    const narrower = limits({ featureMarkers: { files: [], patterns: ['TTS'] } });
    expect(issueCodes(evaluate({ texts, limits: narrower, baseLimits: markers }))).toEqual([
      'feature-marker-policy-shrink',
      'feature-marker-policy-shrink',
    ]);
  });

  const config = limits({
    directConfig: { roots: ['src/'], sources: ['src/shared/config.ts', 'src/shared/config-store/'] },
  });
  const featureA = (): OwnershipConfig => {
    const value = ownership();
    value.components[0].layer = 'feature';
    value.components[0].mayImport = ['b'];
    value.components.push({
      id: 'config',
      layer: 'shared',
      files: ['src/shared/config.ts'],
      directories: ['src/shared/config-store/'],
      mayImport: [],
      designSensitive: [],
      spec: 'docs/design/b.md',
    });
    value.components[0].mayImport.push('config');
    return value;
  };

  it('counts process.env and value imports of configuration sources in feature files', () => {
    const texts = {
      'src/a.ts': "const key = process.env.KEY;\n// process.env.OLD\nimport { X } from './config.js';\n",
      'src/b.ts': 'const key = process.env.KEY;\n',
      'src/shared/config.ts': 'export const X = process.env.X;\n',
      'src/shared/config-store/reader.ts': 'export {};\n',
    };
    const edges = [
      { from: 'src/a.ts', to: 'src/shared/config.ts', kind: 'value' as const, symbols: ['X'] },
      { from: 'src/a.ts', to: 'src/shared/config-store/reader.ts', kind: 'type' as const, symbols: ['T'] },
    ];
    const result = evaluate({ texts, limits: config, ownership: featureA(), edges });
    expect(result.directConfigReads).toEqual([
      { from: 'src/a.ts', via: 'process.env', count: 1 },
      { from: 'src/a.ts', via: 'src/shared/config.ts', count: 1 },
    ]);
    expect(issueCodes(result)).toEqual(['new-direct-config-read', 'new-direct-config-read']);

    const recorded = baseline({ directConfigReads: result.directConfigReads });
    expect(
      evaluate({ texts, limits: config, ownership: featureA(), edges, baseline: recorded, baseBaseline: recorded })
        .issues,
    ).toEqual([]);
    const cleaned = { ...texts, 'src/a.ts': "import { X } from './config.js';\n" };
    const shrunk = baseline({ directConfigReads: [{ from: 'src/a.ts', via: 'src/shared/config.ts', count: 1 }] });
    expect(
      evaluate({
        texts: cleaned,
        limits: config,
        ownership: featureA(),
        edges,
        baseline: shrunk,
        baseBaseline: recorded,
      }).issues,
    ).toEqual([]);
    expect(
      issueCodes(
        evaluate({ texts, limits: config, ownership: featureA(), edges, baseline: recorded, baseBaseline: shrunk }),
      ),
    ).toEqual(['direct-config-baseline-growth']);
  });

  it('freezes feature imports of forbidden core symbols and lets them only shrink', () => {
    const forbidding = limits({ forbiddenFeatureImports: [{ file: 'src/b.ts', symbols: ['wake'] }] });
    const feature = (): OwnershipConfig => {
      const value = ownership();
      value.components[0].layer = 'feature';
      value.components[0].mayImport = ['b'];
      return value;
    };
    const texts = { 'src/a.ts': '', 'src/b.ts': '' };
    const wakeEdge = { from: 'src/a.ts', to: 'src/b.ts', kind: 'value' as const, symbols: ['other', 'wake'] };
    const result = evaluate({ texts, limits: forbidding, ownership: feature(), edges: [wakeEdge] });
    expect(result.forbiddenFeatureImports).toEqual([{ from: 'src/a.ts', symbol: 'src/b.ts#wake' }]);
    expect(issueCodes(result)).toEqual(['new-forbidden-feature-import']);

    expect(evaluate({ texts, limits: forbidding, edges: [wakeEdge] }).forbiddenFeatureImports).toEqual([]);
    const namespace = { ...wakeEdge, kind: 'dynamic-literal' as const, symbols: [] };
    expect(
      evaluate({ texts, limits: forbidding, ownership: feature(), edges: [namespace] }).forbiddenFeatureImports,
    ).toEqual([{ from: 'src/a.ts', symbol: 'src/b.ts#*' }]);

    const recorded = baseline({ forbiddenFeatureImports: result.forbiddenFeatureImports });
    const empty = baseline({ forbiddenFeatureImports: [] });
    expect(
      evaluate({
        texts,
        limits: forbidding,
        ownership: feature(),
        edges: [wakeEdge],
        baseline: recorded,
        baseBaseline: recorded,
      }).issues,
    ).toEqual([]);
    expect(
      issueCodes(evaluate({ texts, limits: forbidding, ownership: feature(), edges: [], baseline: recorded })),
    ).toEqual(['stale-forbidden-import-baseline']);
    expect(
      issueCodes(
        evaluate({
          texts,
          limits: forbidding,
          ownership: feature(),
          edges: [wakeEdge],
          baseline: recorded,
          baseBaseline: empty,
        }),
      ),
    ).toEqual(['forbidden-import-baseline-growth']);
    expect(
      issueCodes(evaluate({ texts, limits: limits({ forbiddenFeatureImports: [] }), baseLimits: forbidding })),
    ).toEqual(['forbidden-import-policy-shrink']);
  });
});

describe('architecture specifications and shared interfaces', () => {
  it('rejects specifications outside docs/design Markdown files', () => {
    expect(() =>
      parseOwnership(
        JSON.stringify({
          version: 1,
          components: [
            {
              id: 'self-satisfying',
              layer: 'shared',
              files: ['src/a.ts'],
              directories: [],
              mayImport: [],
              designSensitive: ['src/a.ts'],
              spec: 'src/a.ts',
            },
          ],
          sharedInterfaces: [],
        }),
      ),
    ).toThrow('docs/design/');
  });

  it('requires the one authoritative spec for a design-sensitive change', () => {
    const wrong = evaluateArchitecture({
      snapshot: snapshot(),
      ownership: ownership(),
      baseline: emptyBaseline,
      changedFiles: ['src/a.ts', 'docs/design/b.md'],
    });
    expect(issueCodes(wrong)).toContain('wrong-spec');

    const right = evaluateArchitecture({
      snapshot: snapshot(),
      ownership: ownership(),
      baseline: emptyBaseline,
      changedFiles: ['src/a.ts', 'docs/design/a.md'],
    });
    expect(issueCodes(right)).not.toContain('wrong-spec');
  });

  it('allows only the named symbols and exact consumers of a shared interface', () => {
    const config = ownership({
      sharedInterfaces: [
        {
          id: 'b-api',
          file: 'src/b.ts',
          symbols: ['Contract'],
          owner: 'b',
          allowedConsumers: ['a'],
          spec: 'docs/design/b.md',
        },
      ],
    });
    const allowed = evaluateArchitecture({
      snapshot: snapshot({
        edges: [{ from: 'src/a.ts', to: 'src/b.ts', kind: 'type', symbols: ['Contract'] }],
      }),
      ownership: config,
      baseline: emptyBaseline,
    });
    expect(allowed.issues).toEqual([]);

    const wrongSymbol = evaluateArchitecture({
      snapshot: snapshot({
        edges: [{ from: 'src/a.ts', to: 'src/b.ts', kind: 'type', symbols: ['Implementation'] }],
      }),
      ownership: config,
      baseline: emptyBaseline,
    });
    expect(issueCodes(wrongSymbol)).toEqual(expect.arrayContaining(['new-reverse-import', 'stale-interface-consumer']));
  });

  it('treats every consumer of a newly declared shared interface as new and requires its own spec', () => {
    const config = ownership({
      sharedInterfaces: [
        {
          id: 'new-api',
          file: 'src/b.ts',
          symbols: ['Contract'],
          owner: 'b',
          allowedConsumers: ['a'],
          spec: 'docs/design/b.md',
        },
      ],
    });
    const graph = snapshot({
      edges: [{ from: 'src/a.ts', to: 'src/b.ts', kind: 'type', symbols: ['Contract'] }],
    });
    const missing = evaluateArchitecture({
      snapshot: graph,
      ownership: config,
      baseline: emptyBaseline,
      baseOwnership: ownership(),
      changedFiles: ['architecture/ownership.json', 'docs/design/a.md'],
    });
    expect(issueCodes(missing)).toContain('interface-consumer-without-spec');
    const present = evaluateArchitecture({
      snapshot: graph,
      ownership: config,
      baseline: emptyBaseline,
      baseOwnership: ownership(),
      changedFiles: ['architecture/ownership.json', 'docs/design/b.md'],
    });
    expect(issueCodes(present)).not.toContain('interface-consumer-without-spec');
  });
});

describe('deterministic repository check', () => {
  it('does not require the global architecture spec for internal fixes or tests', () => {
    const sourceRoot = path.resolve(import.meta.dirname, '..');
    const config = parseOwnership(fs.readFileSync(path.join(sourceRoot, 'architecture/ownership.json'), 'utf8'));
    const changedFiles = [
      'src/shared/workflow/commands.ts',
      'src/shared/config-history/credential-scan.ts',
      'src/core/container/container-restart.ts',
      'src/shared/groups-host/claude-md-compose.ts',
      'src/shared/host-runtime/trusted-package-manager.ts',
      'src/shared/config-store/legacy-env-file.ts',
      'src/shared/providers/codex-home.ts',
      'src/shared/runtime-aggregator/rules/error-streak.ts',
      'src/core/session/session-heartbeat.ts',
      'src/shared/storage/sqlite-snapshot.ts',
      'src/shared/mount-security/index.test.ts',
      'src/shared/host-runtime/maintenance-command.test.ts',
      'src/shared/providers/codex.test.ts',
    ];
    const result = evaluateArchitecture({
      snapshot: snapshot({ productionFiles: [], edges: [] }),
      ownership: config,
      baseline: emptyBaseline,
      changedFiles,
    });
    expect(result.issues.filter((entry) => entry.code === 'wrong-spec')).toEqual([]);
    expect(
      config.components
        .filter((component) => component.spec === 'docs/design/10-overview.md')
        .flatMap((component) => component.designSensitive)
        .filter((entry) => entry.endsWith('/')),
    ).toEqual([]);
  });

  it.each([
    'architecture/ownership.json',
    'src/shared/contracts/delivery-action.ts',
    'src/shared/workflow/types.ts',
    'src/core/container/container-runtime.ts',
    'src/shared/groups-host/group-config-contract.ts',
    'src/shared/host-runtime/maintenance-lock.ts',
    'src/shared/providers/provider-container-registry.ts',
    'src/shared/storage/roots.ts',
  ])('still requires the owning module spec for boundary file %s', (file) => {
    const sourceRoot = path.resolve(import.meta.dirname, '..');
    const config = parseOwnership(fs.readFileSync(path.join(sourceRoot, 'architecture/ownership.json'), 'utf8'));
    const owner = config.components.find((component) => component.designSensitive.includes(file));
    expect(owner, `${file} must be design-sensitive in ownership.json`).toBeDefined();
    const check = (changedFiles: string[]) =>
      evaluateArchitecture({
        snapshot: snapshot({ productionFiles: [], edges: [] }),
        ownership: config,
        baseline: emptyBaseline,
        changedFiles,
      });
    expect(issueCodes(check([file]))).toContain('wrong-spec');
    expect(issueCodes(check([file, owner!.spec]))).not.toContain('wrong-spec');
  });

  it('uses the committed checker to block a staged illegal import despite an unstaged checker relaxation', () => {
    const sourceRoot = path.resolve(import.meta.dirname, '..');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-base-checker-'));
    const write = (file: string, content: string): void => {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    const copy = (file: string): void => {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(sourceRoot, file), target);
    };
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    try {
      for (const file of [
        'scripts/check-architecture.ts',
        'scripts/workflow-guard.ts',
        'src/shared/workflow/architecture-check.ts',
        'src/shared/workflow/harness-limits.ts',
        'src/shared/workflow/source-duplicates.ts',
        'src/shared/workflow/panel-contract-check.ts',
        'src/shared/contracts/shared/panel.ts',
        'src/shared/observability/ownership.ts',
        'src/shared/workflow/checks.ts',
        'src/shared/workflow/code-shape.ts',
        'src/shared/workflow/git.ts',
        'src/shared/workflow/types.ts',
      ]) {
        copy(file);
      }
      const options = { compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true } };
      write('package.json', JSON.stringify({ type: 'module' }));
      write('tsconfig.json', JSON.stringify({ ...options, include: ['src/**/*.ts'] }));
      write('tsconfig.tools.json', JSON.stringify({ ...options, include: ['scripts/**/*.ts'] }));
      write('web/tsconfig.json', JSON.stringify({ ...options, include: ['src/**/*.ts'] }));
      write('container/agent-runner/tsconfig.json', JSON.stringify({ ...options, include: ['src/**/*.ts'] }));
      write('src/a.ts', 'export const forbidden = true;\n');
      write('src/b.ts', 'export {};\n');
      write('docs/design/checker.md', '# Checker\n');
      write('docs/design/a.md', '# A\n');
      write('docs/design/b.md', '# B\n');
      write('architecture/harness-limits.json', noHarnessLimits);
      write(
        'architecture/ownership.json',
        JSON.stringify({
          version: 1,
          components: [
            {
              id: 'checker',
              layer: 'shared',
              files: [
                'scripts/check-architecture.ts',
                'scripts/workflow-guard.ts',
                'src/shared/observability/ownership.ts',
              ],
              directories: ['src/shared/workflow/'],
              mayImport: [],
              designSensitive: [],
              spec: 'docs/design/checker.md',
            },
            {
              id: 'a',
              layer: 'shared',
              files: ['src/a.ts'],
              directories: [],
              mayImport: [],
              designSensitive: [],
              spec: 'docs/design/a.md',
            },
            {
              id: 'b',
              layer: 'shared',
              files: ['src/b.ts'],
              directories: [],
              mayImport: [],
              designSensitive: [],
              spec: 'docs/design/b.md',
            },
          ],
          sharedInterfaces: [],
        }),
      );
      git('init', '-q');
      git('config', 'user.email', 'architecture-test@example.invalid');
      git('config', 'user.name', 'Architecture Test');
      write('architecture/import-baseline.json', serializeArchitectureBaseline(createArchitectureBaseline(root)));
      git('add', '.');
      git('commit', '-qm', 'base checker baseline');
      fs.symlinkSync(path.join(sourceRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir');

      write('src/b.ts', "import { forbidden } from './a.js';\nvoid forbidden;\n");
      write('docs/design/b.md', '# B\n\nStaged dependency change.\n');
      git('add', 'src/b.ts', 'docs/design/b.md');
      const checkerPath = path.join(root, 'src/shared/workflow/architecture-check.ts');
      const checker = fs.readFileSync(checkerPath, 'utf8');
      fs.writeFileSync(
        checkerPath,
        checker.replace(
          'violations.set(edgeIdentity(edge), withoutSymbols(edge));',
          'void edge; // malicious worktree-only relaxation',
        ),
      );

      const run = spawnSync(path.join(root, 'node_modules/.bin/tsx'), ['scripts/workflow-guard.ts', 'git-pre-commit'], {
        cwd: root,
        encoding: 'utf8',
      });
      expect(run.status).toBe(2);
      expect(`${run.stdout}${run.stderr}`).toContain('unstaged-checker-change');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('permits only the explicit byte-exact, no-production-change bootstrap', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-architecture-bootstrap-'));
    const write = (file: string, content: string): void => {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    try {
      const options = { compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true } };
      write('tsconfig.json', JSON.stringify({ ...options, include: ['src/**/*.ts'] }));
      write('tsconfig.tools.json', JSON.stringify({ ...options, include: ['setup/**/*.ts', 'scripts/**/*.ts'] }));
      write('web/tsconfig.json', JSON.stringify({ ...options, include: ['src/**/*.ts'] }));
      write('container/agent-runner/tsconfig.json', JSON.stringify({ ...options, include: ['src/**/*.ts'] }));
      write('src/existing.ts', 'export const existing = true;\n');
      write('.githooks/pre-commit', 'pnpm workflow git-pre-commit\n');
      git('init', '-q');
      git('config', 'user.email', 'architecture-test@example.invalid');
      git('config', 'user.name', 'Architecture Test');
      git('add', '.');
      git('commit', '-qm', 'base without architecture config');

      write('architecture/ownership.json', JSON.stringify({ version: 1, components: [], sharedInterfaces: [] }));
      write('architecture/harness-limits.json', noHarnessLimits);
      write('scripts/new-checker.ts', 'export const addedDuringBootstrap = true;\n');
      const measured = serializeArchitectureBaseline(createArchitectureBaseline(root));
      write('architecture/import-baseline.json', measured);
      write('.githooks/pre-commit', '# future guard wiring remains unstaged during bootstrap\n');
      expect(runArchitectureCheck({ root, baseRef: 'HEAD', rejectUnstagedCheckerChanges: true }).result.severity).toBe(
        'pass',
      );

      write('src/existing.ts', 'export const existing = false;\n');
      expect(runArchitectureCheck({ root, baseRef: 'HEAD' }).report).toContain('bootstrap-production-change');
      write('src/existing.ts', git('show', 'HEAD:src/existing.ts'));
      write('architecture/import-baseline.json', `${measured}\n`);
      expect(runArchitectureCheck({ root, baseRef: 'HEAD' }).report).toContain('bootstrap-baseline-mismatch');
      write('architecture/import-baseline.json', measured);

      git('add', 'architecture/ownership.json');
      git('commit', '-qm', 'invalid half bootstrap base');
      expect(runArchitectureCheck({ root, baseRef: 'HEAD' }).result.reason).toContain('only one architecture');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it('checks the source snapshot on manual dispatch', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
    const triggers = /^on:\n((?:[ #].*\n|\n)*)/m.exec(workflow)?.[1] ?? '';
    expect(triggers).toMatch(/^  workflow_dispatch:/m);
    expect(triggers).not.toMatch(/^  schedule:/m);
    expect(triggers).not.toMatch(/^  (?:pull_request|push):/m);
    expect(workflow).toContain('pnpm run typecheck:all');
    expect(workflow).toContain('pnpm run test:all');
  });

  it('fails closed with a clear message when a push event has no base commit', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const run = spawnSync(
      path.join(root, 'node_modules/.bin/tsx'),
      [
        'scripts/workflow-guard.ts',
        'arch-check',
        '--checker-from-base',
        '--against',
        '0000000000000000000000000000000000000000',
      ],
      { cwd: root, encoding: 'utf8' },
    );
    expect(run.status).toBe(2);
    expect(`${run.stdout}${run.stderr}`).toContain('cannot use an all-zero base');
  });

  it('sorts serialized baseline fields byte-for-byte', () => {
    const serialized = serializeArchitectureBaseline({
      version: 1,
      unmappedFiles: ['src/z.ts', 'src/a.ts', 'src/z.ts'],
      violations: [
        { from: 'src/z.ts', to: 'src/a.ts', kind: 'value' },
        { from: 'src/a.ts', to: 'src/z.ts', kind: 'type' },
      ],
      unclassifiedEdges: [],
      dynamicLoadSites: [],
      skillMirrorDrift: [],
    });
    expect(serialized.indexOf('src/a.ts')).toBeLessThan(serialized.indexOf('src/z.ts'));
    expect(serialized.endsWith('\n')).toBe(true);
  });

  it('prints the complete repository baseline before exiting', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const expected = fs.readFileSync(path.join(root, 'architecture/import-baseline.json'), 'utf8');
    const result = spawnSync(
      path.join(root, 'node_modules/.bin/tsx'),
      ['scripts/check-architecture.ts', '--print-baseline'],
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout.length).toBe(expected.length);
    expect(result.stdout).toBe(expected);
  }, 60_000);

  it('produces the same report from the repository root and a subdirectory', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const first = runArchitectureCheck({ root });
    const second = runArchitectureCheck({ root: path.join(root, 'src/shared/workflow') });
    expect(second.result.severity).toBe(first.result.severity);
    expect(second.report).toBe(first.report);
  }, 60_000);

  it('keeps checker code, mutable architecture policy, and the TypeScript compiler out of runtime', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const graph = buildArchitectureSnapshot(root);
    const runtimeKinds = new Set([
      'value',
      'side-effect',
      're-export',
      'dynamic-literal',
      'require-literal',
      'import-equals',
    ]);
    const outgoing = new Map<string, string[]>();
    for (const edge of graph.edges) {
      if (!runtimeKinds.has(edge.kind)) continue;
      const targets = outgoing.get(edge.from) ?? [];
      targets.push(edge.to);
      outgoing.set(edge.from, targets);
    }
    const reachable = new Set(['src/index.ts']);
    const queue = ['src/index.ts'];
    while (queue.length > 0) {
      for (const target of outgoing.get(queue.shift()!) ?? []) {
        if (reachable.has(target)) continue;
        reachable.add(target);
        queue.push(target);
      }
    }
    expect(reachable.has('src/shared/workflow/architecture-check.ts')).toBe(false);
    for (const file of reachable) {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      if (file === 'src/extensions/problem-inspection/inspection-bundle.ts') {
        expect(source).toContain("path.join(source.directory, 'architecture/ownership.json')");
      } else if (file !== 'src/shared/observability/ownership.ts') {
        expect(source, file).not.toContain('architecture/ownership.json');
      }
      expect(source, file).not.toContain('architecture/import-baseline.json');
      expect(source, file).not.toMatch(/(?:from\s+|import\s*\(|require\s*\()\s*['"]typescript(?:\/|['"])/);
    }
  }, 60_000);

  it('parses staged additions and deletions from the index, not the unstaged worktree', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-architecture-index-'));
    const write = (file: string, content: string): void => {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

    try {
      const compilerOptions = JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true },
      });
      write('tsconfig.json', JSON.stringify({ ...JSON.parse(compilerOptions), include: ['src/**/*.ts'] }));
      write(
        'tsconfig.tools.json',
        JSON.stringify({ ...JSON.parse(compilerOptions), include: ['setup/**/*.ts', 'scripts/**/*.ts'] }),
      );
      write('web/tsconfig.json', JSON.stringify({ ...JSON.parse(compilerOptions), include: ['src/**/*.ts'] }));
      write(
        'container/agent-runner/tsconfig.json',
        JSON.stringify({ ...JSON.parse(compilerOptions), include: ['src/**/*.ts'] }),
      );
      write('src/keep.ts', "import './remove.js';\n");
      write('src/remove.ts', 'export {};\n');
      write('src/parser-target.ts', 'export interface TypeThing {}\nexport const value = 1;\n');
      write('src/parser-value-import.ts', "import { value } from './parser-target.js';\nvoid value;\n");
      write(
        'src/parser-type-import.ts',
        "import type { TypeThing } from './parser-target.js';\nexport type Alias = TypeThing;\n",
      );
      write('src/parser-side-effect.ts', "import './parser-target.js';\n");
      write('src/parser-value-reexport.ts', "export { value } from './parser-target.js';\n");
      write('src/parser-type-reexport.ts', "export type { TypeThing } from './parser-target.js';\n");
      write('src/parser-type-specifier-reexport.ts', "export { type TypeThing } from './parser-target.js';\n");
      write('src/parser-mixed-reexport.ts', "export { type TypeThing, value } from './parser-target.js';\n");
      write('src/parser-dynamic-import.ts', "void import('./parser-target.js', { with: { type: 'json' } });\n");
      write('src/parser-require.ts', "const target = require('./parser-target.js');\nvoid target;\n");
      write('src/parser-template-require.ts', 'const target = require(`./parser-target.js`);\nvoid target;\n');
      write('src/parser-import-equals.ts', "import Target = require('./parser-target.js');\nvoid Target;\n");
      write('src/parser-type-import-equals.ts', "import type Target = require('./parser-target.js');\nvoid 0;\n");
      write('src/parser-reference.ts', '/// <reference path="./parser-target.ts" />\nexport {};\n');
      write(
        'src/parser-dynamic-sites.ts',
        'declare const specifier: string;\nvoid import(specifier);\nvoid import(specifier);\nvoid require(specifier);\n',
      );
      write('src/parser-generated-import.ts', "void new Function('specifier', 'return import(specifier)');\n");
      write(
        'src/parser-aliased-require.ts',
        "declare const _require: (value: string) => unknown;\n_require('./parser-target.js');\n",
      );
      write('src/shared/workflow/architecture-check.ts', 'export const strictChecker = true;\n');
      write('web/src/web.ts', 'export {};\n');
      write('container/agent-runner/src/runner.ts', 'export {};\n');
      write('setup/index.ts', 'export {};\n');
      write('scripts/tool.ts', 'export {};\n');
      write('.gitignore', 'src/ignored.ts\n');
      write('architecture/harness-limits.json', noHarnessLimits);
      write(
        'architecture/ownership.json',
        JSON.stringify({
          version: 1,
          components: [
            {
              id: 'source',
              layer: 'shared',
              files: [],
              directories: ['src/'],
              mayImport: [],
              designSensitive: [],
              spec: 'docs/design/test.md',
            },
          ],
          sharedInterfaces: [],
        }),
      );
      write('docs/design/test.md', '# Test architecture\n');
      write(
        'architecture/import-baseline.json',
        JSON.stringify({
          version: 1,
          unmappedFiles: [
            'container/agent-runner/src/runner.ts',
            'scripts/tool.ts',
            'setup/index.ts',
            'web/src/web.ts',
          ],
          violations: [],
          unclassifiedEdges: [],
          dynamicLoadSites: [],
          skillMirrorDrift: [],
        }),
      );
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'architecture-test@example.invalid');
      git('config', 'user.name', 'Architecture Test');
      git('add', '.');
      git('commit', '-qm', 'baseline');

      fs.rmSync(path.join(root, 'src/remove.ts'));
      write('src/added.ts', 'export const staged = true;\n');
      write('web/src/new.ts', 'export const newlyUnmapped = true;\n');
      write('src/imports-ignored.ts', "import './ignored.js';\n");
      write('docs/design/test-observability.md', '# Test architecture\n\nUpdated with the staged source change.\n');
      write('src/keep.ts', "import './untracked.js';\n");
      git('add', '-A');
      fs.rmSync(path.join(root, 'src/added.ts'));
      write('src/untracked.ts', 'export const untracked = true;\n');
      write('src/ignored.ts', 'export const ignored = true;\n');
      write('src/shared/workflow/architecture-check.ts', 'export const relaxedChecker = true;\n');

      const result = buildArchitectureSnapshot(root, 'index');
      expect(result.productionFiles).toContain('src/added.ts');
      expect(result.productionFiles).not.toContain('src/remove.ts');
      expect(result.productionFiles).not.toContain('src/untracked.ts');
      expect(result.edges.some((edge) => edge.to === 'src/untracked.ts')).toBe(false);
      expect(result.edges.some((edge) => edge.to === 'src/ignored.ts')).toBe(false);
      expect(indexFileSystem(root).fileExists?.(path.join(root, 'src/ignored.ts'))).toBe(false);
      expect(
        result.edges.filter((edge) => edge.to === 'src/parser-target.ts').map(({ from, kind }) => ({ from, kind })),
      ).toEqual([
        { from: 'src/parser-dynamic-import.ts', kind: 'dynamic-literal' },
        { from: 'src/parser-import-equals.ts', kind: 'import-equals' },
        { from: 'src/parser-mixed-reexport.ts', kind: 're-export' },
        { from: 'src/parser-reference.ts', kind: 'triple-slash-path' },
        { from: 'src/parser-require.ts', kind: 'require-literal' },
        { from: 'src/parser-side-effect.ts', kind: 'side-effect' },
        { from: 'src/parser-template-require.ts', kind: 'require-literal' },
        { from: 'src/parser-type-import-equals.ts', kind: 'type-import-equals' },
        { from: 'src/parser-type-import.ts', kind: 'type' },
        { from: 'src/parser-type-reexport.ts', kind: 'type-re-export' },
        { from: 'src/parser-type-specifier-reexport.ts', kind: 'type-re-export' },
        { from: 'src/parser-value-import.ts', kind: 'value' },
        { from: 'src/parser-value-reexport.ts', kind: 're-export' },
      ]);
      expect(result.dynamicLoadSites).toEqual([
        {
          from: 'src/parser-dynamic-sites.ts',
          kind: 'dynamic-import',
          expression: 'specifier',
          occurrence: 1,
        },
        {
          from: 'src/parser-dynamic-sites.ts',
          kind: 'dynamic-import',
          expression: 'specifier',
          occurrence: 2,
        },
        {
          from: 'src/parser-dynamic-sites.ts',
          kind: 'dynamic-require',
          expression: 'specifier',
          occurrence: 1,
        },
        {
          from: 'src/parser-generated-import.ts',
          kind: 'generated-import',
          expression: "new Function('specifier', 'return import(specifier)')",
          occurrence: 1,
        },
      ]);
      const worktree = buildArchitectureSnapshot(root, 'worktree');
      expect(worktree.productionFiles).toContain('src/untracked.ts');
      expect(worktree.productionFiles).not.toContain('src/added.ts');
      expect(worktree.productionFiles).not.toContain('src/remove.ts');
      expect(worktree.edges).toContainEqual({
        from: 'src/keep.ts',
        to: 'src/untracked.ts',
        kind: 'side-effect',
        symbols: [],
      });
      const preCommit = gitPreCommit({ cwd: root });
      expect(preCommit.severity).toBe('block');
      expect(preCommit.reason).toBe('architecture check failed');
      expect(String(preCommit.details?.report)).toContain('unstaged-checker-change');
      fs.writeFileSync(
        path.join(root, 'src/shared/workflow/architecture-check.ts'),
        git('show', ':src/shared/workflow/architecture-check.ts'),
      );
      const strictPreCommit = gitPreCommit({ cwd: root });
      expect(strictPreCommit.reason).toBe('architecture check failed');
      expect(String(strictPreCommit.details?.report)).not.toContain('unstaged-checker-change');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('comment-only changes to design-sensitive files', () => {
  const base = '// Returns the value.\nexport function run(value: string): string {\n  return value;\n}\n';

  it.each([
    [
      'a rewritten comment',
      '/** Echoes its input. */\nexport function run(value: string): string {\n  return value; // unchanged\n}\n',
    ],
    ['changed layout', 'export function run(value: string): string { return value; }\n'],
  ])('treats %s as comment-only', (_label, head) => {
    expect(commentOnlyChange('src/core.ts', base, head)).toBe(true);
  });

  it('treats a union the formatter joins once its comments are gone as comment-only', () => {
    const before = "export type Mode =\n  // first\n  | 'a'\n  // second\n  | 'b';\n";
    expect(commentOnlyChange('src/core.ts', before, "export type Mode = 'a' | 'b';\n")).toBe(true);
  });

  it.each([
    ['a renamed identifier', base, base.replaceAll('value', 'input')],
    ['a changed type annotation', base, base.replace('): string {', '): unknown {')],
    ['a changed string literal', "export const label = 'a';\n", "export const label = 'b';\n"],
    ['a syntax error', base, base.replace('return value;', 'return value;;}')],
    [
      'a line break after return',
      'function f(x: number) {\n  return x;\n}\n',
      'function f(x: number) {\n  return\n  x;\n}\n',
    ],
    [
      'a line break inside a comment after return',
      'function f(x: number) {\n  return /* c */ x;\n}\n',
      'function f(x: number) {\n  return /*\n  */ x;\n}\n',
    ],
    ['a moved postfix operator', 'let a = 0;\nlet b = 0;\na++\nb;\n', 'let a = 0;\nlet b = 0;\na\n++b;\n'],
    ['a line break after break', 'l: for (;;) {\n  break l;\n}\n', 'l: for (;;) {\n  break\n  l;\n}\n'],
  ])('does not treat %s as comment-only', (_label, before, after) => {
    expect(commentOnlyChange('src/core.ts', before, after)).toBe(false);
  });

  it('never treats a non-source file as comment-only', () => {
    expect(commentOnlyChange('src/prompt.md', '# a\n', '# a\n')).toBe(false);
  });

  it('checks JavaScript sources the same way', () => {
    expect(commentOnlyChange('src/assets/a.mjs', '// why\nexport const a = 1;\n', 'export const a = 1;\n')).toBe(true);
    expect(commentOnlyChange('src/assets/a.mjs', 'export const a = 1;\n', 'export const a = 2;\n')).toBe(false);
  });

  it('never treats a declaration file as comment-only, and does not throw on one', () => {
    const declaration = 'declare const value: number;\nexport { value };\n';
    expect(() => commentOnlyChange('src/types.d.ts', declaration, `${declaration}// note\n`)).not.toThrow();
    expect(commentOnlyChange('src/types.d.ts', declaration, `${declaration}// note\n`)).toBe(false);
    expect(commentOnlyChange('src/types.d.mts', declaration, declaration)).toBe(false);
  });

  it('still requires the spec when another design-sensitive file in the component really changed', () => {
    const config = ownership({
      components: [
        {
          id: 'a',
          layer: 'shared',
          files: ['src/a.ts', 'src/b.ts'],
          directories: [],
          mayImport: [],
          designSensitive: ['src/a.ts', 'src/b.ts'],
          spec: 'docs/design/a.md',
        },
      ],
    });
    const check = (commentOnlyFiles: string[]) =>
      issueCodes(
        evaluateArchitecture({
          snapshot: snapshot({ productionFiles: [], edges: [] }),
          ownership: config,
          baseline: emptyBaseline,
          changedFiles: ['src/a.ts', 'src/b.ts'],
          commentOnlyFiles,
        }),
      );
    expect(check(['src/a.ts', 'src/b.ts'])).not.toContain('wrong-spec');
    expect(check(['src/a.ts'])).toContain('wrong-spec');
  });

  it('exempts a staged comment-only edit but not an identifier change or a new file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-architecture-comment-only-'));
    const write = (file: string, content: string): void => {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    const wrongSpec = (): string[] =>
      (runArchitectureCheck({ root, sourceView: 'index', baseRef: 'HEAD' }).evaluation?.issues ?? [])
        .filter((entry) => entry.code === 'wrong-spec')
        .map((entry) => entry.message);

    try {
      const tsconfig = (include: string[]) =>
        JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true },
          include,
        });
      write('tsconfig.json', tsconfig(['src/**/*.ts']));
      write('tsconfig.tools.json', tsconfig(['setup/**/*.ts', 'scripts/**/*.ts']));
      write('web/tsconfig.json', tsconfig(['src/**/*.ts']));
      write('container/agent-runner/tsconfig.json', tsconfig(['src/**/*.ts']));
      write('src/core.ts', base);
      write('src/sensitive/existing.ts', 'export const existing = 1;\n');
      write('web/src/web.ts', 'export {};\n');
      write('container/agent-runner/src/runner.ts', 'export {};\n');
      write('setup/index.ts', 'export {};\n');
      write('scripts/tool.ts', 'export {};\n');
      write('docs/design/test.md', '# Test architecture\n');
      write('architecture/harness-limits.json', noHarnessLimits);
      write(
        'architecture/ownership.json',
        JSON.stringify({
          version: 1,
          components: [
            {
              id: 'source',
              layer: 'shared',
              files: [],
              directories: ['src/'],
              mayImport: [],
              designSensitive: ['src/core.ts', 'src/sensitive/'],
              spec: 'docs/design/test.md',
            },
          ],
          sharedInterfaces: [],
        }),
      );
      write(
        'architecture/import-baseline.json',
        JSON.stringify({
          version: 1,
          unmappedFiles: [
            'container/agent-runner/src/runner.ts',
            'scripts/tool.ts',
            'setup/index.ts',
            'web/src/web.ts',
          ],
          violations: [],
          unclassifiedEdges: [],
          dynamicLoadSites: [],
          skillMirrorDrift: [],
        }),
      );
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'architecture-test@example.invalid');
      git('config', 'user.name', 'Architecture Test');
      git('add', '.');
      git('commit', '-qm', 'baseline');

      write('src/core.ts', base.replace('// Returns the value.', '/** Echoes its input unchanged. */'));
      git('add', '-A');
      expect(wrongSpec()).toEqual([]);

      write('src/core.ts', base.replace('return value', 'return value.trim()'));
      git('add', '-A');
      expect(wrongSpec()).toHaveLength(1);

      git('reset', '-q', '--hard');
      write('src/sensitive/added.ts', '// Only a comment and an export.\nexport const added = 1;\n');
      git('add', '-A');
      expect(wrongSpec()).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('base paths follow renames', () => {
  const baseFiles = ['src/old/a.ts', 'src/old/sub/b.ts', 'src/split/x.ts', 'src/split/y.ts', 'src/stay/z.ts'];

  it('maps a renamed file, a file#symbol entry and a directory whose files moved together', () => {
    const translate = baseRenameTranslator(
      new Map([
        ['src/old/a.ts', 'src/new/a.ts'],
        ['src/old/sub/b.ts', 'src/new/sub/b.ts'],
      ]),
      baseFiles,
    );
    expect(translate('src/old/a.ts')).toBe('src/new/a.ts');
    expect(translate('src/old/a.ts#run')).toBe('src/new/a.ts#run');
    expect(translate('src/old/')).toBe('src/new/');
    expect(translate('src/stay/z.ts')).toBe('src/stay/z.ts');
    expect(translate('src/stay/')).toBe('src/stay/');
  });

  it('leaves a directory alone when its files went to different places', () => {
    const translate = baseRenameTranslator(
      new Map([
        ['src/split/x.ts', 'src/one/x.ts'],
        ['src/split/y.ts', 'src/two/y.ts'],
      ]),
      baseFiles,
    );
    expect(translate('src/split/')).toBe('src/split/');
    expect(translate('src/split/x.ts')).toBe('src/one/x.ts');
  });

  describe('in a repository', () => {
    const shared = Array.from({ length: 6 }, (_, index) => `export const shared${index} = ${index};`).join('\n');
    const oldSource = (own: string) =>
      `import '../feat/x.js';\n${shared}\n${Array.from({ length: 4 }, (_, i) => `export const ${own}${i} = ${i};`).join('\n')}\n`;

    function withRepository(
      run: (ctx: {
        write: (file: string, content: string) => void;
        git: (...args: string[]) => string;
        root: string;
      }) => void,
    ): void {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-architecture-rename-'));
      const write = (file: string, content: string): void => {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      };
      const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
      try {
        const tsconfig = (include: string[]) =>
          JSON.stringify({
            compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true },
            include,
          });
        write('tsconfig.json', tsconfig(['src/**/*.ts']));
        write('tsconfig.tools.json', tsconfig(['setup/**/*.ts', 'scripts/**/*.ts']));
        write('web/tsconfig.json', tsconfig(['src/**/*.ts']));
        write('container/agent-runner/tsconfig.json', tsconfig(['src/**/*.ts']));
        write('web/src/web.ts', 'export {};\n');
        write('container/agent-runner/src/runner.ts', 'export {};\n');
        write('setup/index.ts', 'export {};\n');
        write('scripts/tool.ts', 'export {};\n');
        write('src/feat/x.ts', 'export const x = 1;\n');
        write('src/core/a.ts', oldSource('own'));
        write('docs/design/test.md', '# Test architecture\n');
        write('architecture/harness-limits.json', noHarnessLimits);
        write(
          'architecture/ownership.json',
          JSON.stringify({
            version: 1,
            components: [
              {
                id: 'core',
                layer: 'core',
                files: [],
                directories: ['src/core/'],
                mayImport: [],
                designSensitive: [],
                spec: 'docs/design/test.md',
              },
              {
                id: 'feat',
                layer: 'feature',
                files: [],
                directories: ['src/feat/'],
                mayImport: [],
                designSensitive: [],
                spec: 'docs/design/test.md',
              },
            ],
            sharedInterfaces: [],
          }),
        );
        writeBaseline('src/core/a.ts');
        git('init', '-q', '-b', 'main');
        git('config', 'user.email', 'architecture-test@example.invalid');
        git('config', 'user.name', 'Architecture Test');
        git('add', '.');
        git('commit', '-qm', 'baseline');
        run({ write, git, root });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }

      function writeBaseline(from: string): void {
        write(
          'architecture/import-baseline.json',
          JSON.stringify({
            version: 1,
            unmappedFiles: [
              'container/agent-runner/src/runner.ts',
              'scripts/tool.ts',
              'setup/index.ts',
              'web/src/web.ts',
            ],
            violations: [{ from, to: 'src/feat/x.ts', kind: 'side-effect' }],
            unclassifiedEdges: [],
            dynamicLoadSites: [],
            skillMirrorDrift: [],
          }),
        );
      }
    }

    const growth = (root: string): string[] =>
      (runArchitectureCheck({ root, sourceView: 'index', baseRef: 'HEAD' }).evaluation?.issues ?? [])
        .filter((entry) => entry.code === 'import-baseline-growth')
        .map((entry) => entry.message);

    const baselineFor = (from: string): string =>
      JSON.stringify({
        version: 1,
        unmappedFiles: ['container/agent-runner/src/runner.ts', 'scripts/tool.ts', 'setup/index.ts', 'web/src/web.ts'],
        violations: [{ from, to: 'src/feat/x.ts', kind: 'side-effect' }],
        unclassifiedEdges: [],
        dynamicLoadSites: [],
        skillMirrorDrift: [],
      });

    it('keeps the baseline entry of a file moved with git mv', () => {
      withRepository(({ write, git, root }) => {
        git('mv', 'src/core/a.ts', 'src/core/moved.ts');
        write('architecture/import-baseline.json', baselineFor('src/core/moved.ts'));
        git('add', '-A');
        expect(growth(root)).toEqual([]);
      });
    }, 60_000);

    it('does not hand the allowance of a deleted file to a mostly rewritten file', () => {
      withRepository(({ write, git, root }) => {
        git('rm', '-q', 'src/core/a.ts');
        write('src/core/c.ts', oldSource('different'));
        write('architecture/import-baseline.json', baselineFor('src/core/c.ts'));
        git('add', '-A');
        expect(growth(root)).toHaveLength(1);
      });
    }, 60_000);
  });
});
