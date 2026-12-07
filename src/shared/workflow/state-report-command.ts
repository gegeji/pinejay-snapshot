import os from 'node:os';
import path from 'node:path';

import { pass, warn } from './checks.js';
import { repoRoot } from './git.js';
import { buildStateReport, formatBytes, policyCategory } from '../storage/state-report.js';
import type { CommandContext } from './commands.js';
import type { WorkflowResult } from './types.js';

export interface StateReportOptions {
  all?: boolean;
}

const SIGNIFICANT_BYTES = 64 * 1024 * 1024;

export function stateReport(ctx: CommandContext, options: StateReportOptions = {}): WorkflowResult {
  let root: string;
  try {
    root = repoRoot(ctx.cwd);
  } catch {
    root = ctx.cwd;
  }

  const report = buildStateReport(root, [path.join(os.homedir(), '.nanoclaw')]);

  const perCategory = new Map<string, { bytes: number; files: number }>();
  for (const entry of report.byCategory) {
    const existing = perCategory.get(entry.categoryId) ?? { bytes: 0, files: 0 };
    existing.bytes += entry.bytes;
    existing.files += entry.files;
    perCategory.set(entry.categoryId, existing);
  }

  const categories = [...perCategory.entries()]
    .map(([categoryId, totals]) => {
      const policy = policyCategory(categoryId);
      return {
        category: categoryId,
        bytes: totals.bytes,
        human: formatBytes(totals.bytes),
        files: totals.files,
        owner: policy?.owner ?? 'UNOWNED',
        rebuildable: policy?.rebuildable ?? false,
        cleanup: policy?.cleanup ?? 'UNDECLARED',
      };
    })
    .sort((a, b) => b.bytes - a.bytes);

  const shown = options.all ? categories : categories.filter((c) => c.bytes >= SIGNIFICANT_BYTES);

  const details = {
    roots: report.roots,
    total: formatBytes(report.totalBytes),
    classified: formatBytes(report.classifiedBytes),
    unclassified: formatBytes(report.unclassifiedBytes),
    unclassifiedBytes: report.unclassifiedBytes,
    reclaimableNow: formatBytes(
      categories
        .filter((c) => c.rebuildable && c.cleanup === 'rebuildable-cleanup')
        .reduce((sum, c) => sum + c.bytes, 0),
    ),
    categories: shown,
    topGroups: report.byGroup.slice(0, 10).map((g) => ({ group: g.group, bytes: formatBytes(g.bytes) })),
    ...(report.topUnclassified.length > 0
      ? { topUnclassified: report.topUnclassified.map((u) => ({ path: u.path, bytes: formatBytes(u.bytes) })) }
      : {}),
    ...(report.unreadable.length > 0 ? { unreadable: report.unreadable.slice(0, 20) } : {}),
  };

  if (report.unclassifiedBytes > 0) {
    return warn(
      `workflow state-report: ${formatBytes(report.totalBytes)} total, ${formatBytes(
        report.unclassifiedBytes,
      )} unclassified`,
      'Add a rule and a state-policy category for each path under topUnclassified; state-cleanup refuses unclassified bytes.',
      details,
    );
  }

  if (report.unreadable.length > 0) {
    return warn(
      `workflow state-report: ${formatBytes(report.totalBytes)} total, ${report.unreadable.length} path(s) unreadable`,
      'The total is a lower bound until these paths can be read.',
      details,
    );
  }

  return pass(`workflow state-report: ${formatBytes(report.totalBytes)} total, fully classified`, details);
}
