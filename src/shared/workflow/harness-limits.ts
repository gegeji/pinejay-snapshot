import type { ArchitectureIssue } from './architecture-check.js';

export interface LineLimit {
  file: string;
  maxLines: number;
  targetMaxLines: number;
}

export interface HarnessLimits {
  version: 1;
  lineLimits: LineLimit[];
  featureMarkers: { files: string[]; patterns: string[] };
  directConfig: { roots: string[]; sources: string[] };
  forbiddenFeatureImports?: ForbiddenImportRule[];
}

export interface ForbiddenImportRule {
  file: string;
  symbols: string[];
}

export interface ForbiddenFeatureImport {
  from: string;
  symbol: string;
}

export interface FeatureMarkerCount {
  file: string;
  count: number;
}

export interface DirectConfigRead {
  from: string;
  via: string;
  count: number;
}

export const PROCESS_ENV_VIA = 'process.env';

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new Error(`${label} must be an array of non-empty strings`);
  }
  if (new Set(value).size !== value.length) throw new Error(`${label} contains duplicates`);
  return [...(value as string[])];
}

function requireCount(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

export function parseHarnessLimits(raw: string): HarnessLimits {
  const value = JSON.parse(raw) as Record<string, unknown>;
  if (value.version !== 1) throw new Error('harness limits version must be 1');
  if (!Array.isArray(value.lineLimits)) throw new Error('harness-limits.lineLimits must be an array');
  const lineLimits = value.lineLimits.map((item, index): LineLimit => {
    const row = item as Record<string, unknown>;
    if (typeof row.file !== 'string' || !row.file)
      throw new Error(`harness-limits.lineLimits[${index}].file is invalid`);
    const maxLines = requireCount(row.maxLines, `harness-limits.lineLimits[${index}].maxLines`);
    const targetMaxLines = requireCount(row.targetMaxLines, `harness-limits.lineLimits[${index}].targetMaxLines`);
    if (targetMaxLines > maxLines) {
      throw new Error(`harness-limits.lineLimits[${index}].targetMaxLines must not exceed maxLines`);
    }
    return { file: row.file, maxLines, targetMaxLines };
  });
  if (new Set(lineLimits.map((entry) => entry.file)).size !== lineLimits.length) {
    throw new Error('harness-limits.lineLimits contains duplicate files');
  }
  const markers = value.featureMarkers as Record<string, unknown> | undefined;
  if (!markers || typeof markers !== 'object') throw new Error('harness-limits.featureMarkers must be an object');
  const patterns = requireStringArray(markers.patterns, 'harness-limits.featureMarkers.patterns');
  for (const pattern of patterns) {
    try {
      new RegExp(pattern);
    } catch (error) {
      throw new Error(`harness-limits.featureMarkers.patterns has an invalid regular expression: ${pattern}`, {
        cause: error,
      });
    }
  }
  const config = value.directConfig as Record<string, unknown> | undefined;
  if (!config || typeof config !== 'object') throw new Error('harness-limits.directConfig must be an object');
  let forbiddenFeatureImports: ForbiddenImportRule[] | undefined;
  if (value.forbiddenFeatureImports !== undefined) {
    if (!Array.isArray(value.forbiddenFeatureImports)) {
      throw new Error('harness-limits.forbiddenFeatureImports must be an array');
    }
    forbiddenFeatureImports = value.forbiddenFeatureImports.map((item, index): ForbiddenImportRule => {
      const row = item as Record<string, unknown>;
      if (typeof row.file !== 'string' || !row.file) {
        throw new Error(`harness-limits.forbiddenFeatureImports[${index}].file is invalid`);
      }
      return {
        file: row.file,
        symbols: requireStringArray(row.symbols, `harness-limits.forbiddenFeatureImports[${index}].symbols`),
      };
    });
    if (new Set(forbiddenFeatureImports.map((rule) => rule.file)).size !== forbiddenFeatureImports.length) {
      throw new Error('harness-limits.forbiddenFeatureImports contains duplicate files');
    }
  }
  return {
    version: 1,
    lineLimits,
    featureMarkers: { files: requireStringArray(markers.files, 'harness-limits.featureMarkers.files'), patterns },
    directConfig: {
      roots: requireStringArray(config.roots, 'harness-limits.directConfig.roots'),
      sources: requireStringArray(config.sources, 'harness-limits.directConfig.sources'),
    },
    ...(forbiddenFeatureImports ? { forbiddenFeatureImports } : {}),
  };
}

function forbiddenImportIdentity(entry: ForbiddenFeatureImport): string {
  return `${entry.from}\u0000${entry.symbol}`;
}

export function compareForbiddenFeatureImports(a: ForbiddenFeatureImport, b: ForbiddenFeatureImport): number {
  return forbiddenImportIdentity(a).localeCompare(forbiddenImportIdentity(b), 'en');
}

export function parseForbiddenFeatureImports(value: unknown, label: string): ForbiddenFeatureImport[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const rows = value.map((item, index): ForbiddenFeatureImport => {
    const row = item as Record<string, unknown>;
    if (typeof row.from !== 'string' || typeof row.symbol !== 'string')
      throw new Error(`${label}[${index}] is invalid`);
    return { from: row.from, symbol: row.symbol };
  });
  if (new Set(rows.map(forbiddenImportIdentity)).size !== rows.length) throw new Error(`${label} contains duplicates`);
  return rows.sort(compareForbiddenFeatureImports);
}

export function measureForbiddenFeatureImports(
  limits: HarnessLimits,
  edges: readonly { from: string; to: string; symbols: string[] }[],
  isFeature: (file: string) => boolean,
): ForbiddenFeatureImport[] {
  const rules = new Map((limits.forbiddenFeatureImports ?? []).map((rule) => [rule.file, new Set(rule.symbols)]));
  const found = new Map<string, ForbiddenFeatureImport>();
  for (const edge of edges) {
    const symbols = rules.get(edge.to);
    if (!symbols || !isFeature(edge.from)) continue;
    const imported = edge.symbols.length === 0 || edge.symbols.includes('*') ? ['*'] : edge.symbols;
    for (const symbol of imported) {
      if (symbol !== '*' && !symbols.has(symbol)) continue;
      const entry = { from: edge.from, symbol: `${edge.to}#${symbol}` };
      found.set(forbiddenImportIdentity(entry), entry);
    }
  }
  return [...found.values()].sort(compareForbiddenFeatureImports);
}

export function evaluateForbiddenFeatureImports(args: {
  limits: HarnessLimits;
  baseLimits?: HarnessLimits | null;
  actual: ForbiddenFeatureImport[];
  baseline: ForbiddenFeatureImport[];
  base?: ForbiddenFeatureImport[] | null;
}): ArchitectureIssue[] {
  const issues: ArchitectureIssue[] = [];
  const recorded = new Set(args.baseline.map(forbiddenImportIdentity));
  const actual = new Set(args.actual.map(forbiddenImportIdentity));
  for (const entry of args.actual) {
    if (!recorded.has(forbiddenImportIdentity(entry))) {
      issues.push(
        issue(
          'new-forbidden-feature-import',
          `${entry.from} imports ${entry.symbol}; ask the core through the extension capabilities instead`,
        ),
      );
    }
  }
  for (const entry of args.baseline) {
    if (!actual.has(forbiddenImportIdentity(entry))) {
      issues.push(
        issue(
          'stale-forbidden-import-baseline',
          `remove resolved entry from baseline: ${entry.from} imports ${entry.symbol}`,
        ),
      );
    }
  }
  if (args.base) {
    const base = new Set(args.base.map(forbiddenImportIdentity));
    for (const entry of args.baseline) {
      if (!base.has(forbiddenImportIdentity(entry))) {
        issues.push(
          issue(
            'forbidden-import-baseline-growth',
            `forbidden import baseline may not grow: ${entry.from} imports ${entry.symbol}`,
          ),
        );
      }
    }
  }
  if (args.baseLimits?.forbiddenFeatureImports) {
    const current = new Map(
      (args.limits.forbiddenFeatureImports ?? []).map((rule) => [rule.file, new Set(rule.symbols)]),
    );
    for (const rule of args.baseLimits.forbiddenFeatureImports) {
      for (const symbol of rule.symbols) {
        if (!current.get(rule.file)?.has(symbol)) {
          issues.push(
            issue('forbidden-import-policy-shrink', `forbidden import may not be removed: ${rule.file}#${symbol}`),
          );
        }
      }
    }
  }
  return issues;
}

export function parseFeatureMarkerCounts(value: unknown, label: string): FeatureMarkerCount[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const rows = value.map((item, index): FeatureMarkerCount => {
    const row = item as Record<string, unknown>;
    if (typeof row.file !== 'string') throw new Error(`${label}[${index}] is invalid`);
    return { file: row.file, count: requireCount(row.count, `${label}[${index}].count`) };
  });
  if (new Set(rows.map((row) => row.file)).size !== rows.length) throw new Error(`${label} contains duplicate files`);
  return rows.sort(compareFeatureMarkerCounts);
}

export function parseDirectConfigReads(value: unknown, label: string): DirectConfigRead[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const rows = value.map((item, index): DirectConfigRead => {
    const row = item as Record<string, unknown>;
    if (typeof row.from !== 'string' || typeof row.via !== 'string') throw new Error(`${label}[${index}] is invalid`);
    return { from: row.from, via: row.via, count: requireCount(row.count, `${label}[${index}].count`) };
  });
  if (new Set(rows.map(directConfigIdentity)).size !== rows.length) throw new Error(`${label} contains duplicates`);
  return rows.sort(compareDirectConfigReads);
}

function compareFeatureMarkerCounts(a: FeatureMarkerCount, b: FeatureMarkerCount): number {
  return a.file.localeCompare(b.file, 'en');
}

function directConfigIdentity(entry: Pick<DirectConfigRead, 'from' | 'via'>): string {
  return `${entry.from}\u0000${entry.via}`;
}

export function compareDirectConfigReads(a: DirectConfigRead, b: DirectConfigRead): number {
  return directConfigIdentity(a).localeCompare(directConfigIdentity(b), 'en');
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const lines = text.split('\n').length;
  return text.endsWith('\n') ? lines - 1 : lines;
}

function codeLines(text: string): string[] {
  return text.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));
}

export function measureFeatureMarkers(
  limits: HarnessLimits,
  fileText: (file: string) => string | null,
): { counts: FeatureMarkerCount[]; missing: string[] } {
  const patterns = limits.featureMarkers.patterns.map((pattern) => new RegExp(pattern));
  const counts: FeatureMarkerCount[] = [];
  const missing: string[] = [];
  for (const file of limits.featureMarkers.files) {
    const text = fileText(file);
    if (text === null) {
      missing.push(file);
      continue;
    }
    const count = codeLines(text).filter((line) => patterns.some((pattern) => pattern.test(line))).length;
    if (count > 0) counts.push({ file, count });
  }
  return { counts: counts.sort(compareFeatureMarkerCounts), missing: missing.sort() };
}

const PROCESS_ENV = /\bprocess\.env\b/;

export function processEnvLineCount(text: string): number {
  return codeLines(text).filter((line) => PROCESS_ENV.test(line)).length;
}

export function isConfigSource(file: string, sources: readonly string[]): boolean {
  return sources.some((source) => (source.endsWith('/') ? file.startsWith(source) : file === source));
}

function issue(code: string, message: string): ArchitectureIssue {
  return { code, message };
}

function setDifference(left: Iterable<string>, right: Set<string>): string[] {
  return [...new Set([...left].filter((value) => !right.has(value)))].sort((a, b) => a.localeCompare(b, 'en'));
}

export function evaluateHarnessLimits(args: {
  limits: HarnessLimits;
  baseLimits?: HarnessLimits | null;
  fileText: (file: string) => string | null;
  fileExists: (file: string) => boolean;
  featureMarkerCounts: FeatureMarkerCount[];
  directConfigReads: DirectConfigRead[];
  baselineFeatureMarkerCounts: FeatureMarkerCount[];
  baselineDirectConfigReads: DirectConfigRead[];
  baseFeatureMarkerCounts?: FeatureMarkerCount[] | null;
  baseDirectConfigReads?: DirectConfigRead[] | null;
}): ArchitectureIssue[] {
  const issues: ArchitectureIssue[] = [];
  const { limits } = args;

  for (const limit of limits.lineLimits) {
    const text = args.fileText(limit.file);
    if (text === null) {
      issues.push(issue('line-limit-missing-file', `line limit names a missing file: ${limit.file}`));
      continue;
    }
    const lines = countLines(text);
    if (lines > limit.maxLines) {
      issues.push(issue('line-limit-exceeded', `${limit.file} has ${lines} lines, limit ${limit.maxLines}`));
    }
  }

  const measured = measureFeatureMarkers(limits, args.fileText);
  for (const file of measured.missing) {
    issues.push(issue('feature-marker-missing-file', `feature marker scan names a missing file: ${file}`));
  }

  const actualMarkers = new Map(args.featureMarkerCounts.map((entry) => [entry.file, entry.count]));
  const baselineMarkers = new Map(args.baselineFeatureMarkerCounts.map((entry) => [entry.file, entry.count]));
  for (const [file, count] of actualMarkers) {
    const recorded = baselineMarkers.get(file) ?? 0;
    if (count > recorded) {
      issues.push(issue('new-feature-marker', `${file} has ${count} feature marker lines, baseline ${recorded}`));
    }
  }
  for (const [file, recorded] of baselineMarkers) {
    const count = actualMarkers.get(file) ?? 0;
    if (count < recorded) {
      issues.push(
        issue(
          'stale-feature-marker-baseline',
          `lower the feature marker baseline for ${file}: ${recorded} -> ${count}`,
        ),
      );
    }
  }

  const actualReads = new Map(args.directConfigReads.map((entry) => [directConfigIdentity(entry), entry]));
  const baselineReads = new Map(args.baselineDirectConfigReads.map((entry) => [directConfigIdentity(entry), entry]));
  for (const [id, entry] of actualReads) {
    const recorded = baselineReads.get(id)?.count ?? 0;
    if (entry.count > recorded) {
      issues.push(
        issue(
          'new-direct-config-read',
          `${entry.from} reads ${entry.via} directly (${entry.count}, baseline ${recorded}); use the extension settings interface`,
        ),
      );
    }
  }
  for (const [id, entry] of baselineReads) {
    const count = actualReads.get(id)?.count ?? 0;
    if (count < entry.count) {
      issues.push(
        issue(
          'stale-direct-config-baseline',
          `lower the direct config baseline for ${entry.from} via ${entry.via}: ${entry.count} -> ${count}`,
        ),
      );
    }
  }

  if (args.baseLimits) {
    const current = new Map(limits.lineLimits.map((entry) => [entry.file, entry]));
    for (const prior of args.baseLimits.lineLimits) {
      const now = current.get(prior.file);
      if (!now) {
        if (args.fileExists(prior.file)) {
          issues.push(
            issue('line-limit-removed', `line limit may not be removed while the file exists: ${prior.file}`),
          );
        }
        continue;
      }
      if (now.maxLines > prior.maxLines) {
        issues.push(
          issue('line-limit-growth', `${prior.file} limit may not grow: ${prior.maxLines} -> ${now.maxLines}`),
        );
      }
      if (now.targetMaxLines > prior.targetMaxLines) {
        issues.push(
          issue(
            'line-limit-growth',
            `${prior.file} target may not grow: ${prior.targetMaxLines} -> ${now.targetMaxLines}`,
          ),
        );
      }
    }
    for (const pattern of setDifference(
      args.baseLimits.featureMarkers.patterns,
      new Set(limits.featureMarkers.patterns),
    )) {
      issues.push(issue('feature-marker-policy-shrink', `feature marker pattern may not be removed: ${pattern}`));
    }
    for (const file of setDifference(args.baseLimits.featureMarkers.files, new Set(limits.featureMarkers.files))) {
      if (args.fileExists(file)) {
        issues.push(
          issue('feature-marker-policy-shrink', `feature marker file may not be removed while it exists: ${file}`),
        );
      }
    }
    for (const root of setDifference(args.baseLimits.directConfig.roots, new Set(limits.directConfig.roots))) {
      issues.push(issue('direct-config-policy-shrink', `direct config root may not be removed: ${root}`));
    }
    for (const source of setDifference(args.baseLimits.directConfig.sources, new Set(limits.directConfig.sources))) {
      if (args.fileExists(source) || source.endsWith('/')) {
        issues.push(issue('direct-config-policy-shrink', `direct config source may not be removed: ${source}`));
      }
    }
  }

  if (args.baseFeatureMarkerCounts) {
    const base = new Map(args.baseFeatureMarkerCounts.map((entry) => [entry.file, entry.count]));
    for (const entry of args.baselineFeatureMarkerCounts) {
      const prior = base.get(entry.file) ?? 0;
      if (entry.count > prior) {
        issues.push(
          issue(
            'feature-marker-baseline-growth',
            `feature marker baseline may not grow: ${entry.file} ${prior} -> ${entry.count}`,
          ),
        );
      }
    }
  }
  if (args.baseDirectConfigReads) {
    const base = new Map(args.baseDirectConfigReads.map((entry) => [directConfigIdentity(entry), entry.count]));
    for (const entry of args.baselineDirectConfigReads) {
      const prior = base.get(directConfigIdentity(entry)) ?? 0;
      if (entry.count > prior) {
        issues.push(
          issue(
            'direct-config-baseline-growth',
            `direct config baseline may not grow: ${entry.from} via ${entry.via} ${prior} -> ${entry.count}`,
          ),
        );
      }
    }
  }
  return issues;
}
