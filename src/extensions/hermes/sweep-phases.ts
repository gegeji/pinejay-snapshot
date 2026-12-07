import path from 'node:path';

import type { SweepPhaseContribution } from '../../shared/contracts/sweep-extension.js';
import { log } from '../../shared/log.js';

import { hermesHost, hermesStateDir } from './host-context.js';
import { prepareHermesDueTasks, pruneHermesTrail, settleHermesRuns, type ReviewTrailWriter } from './prewake.js';
import { listRecentReviewItems, type ReviewItem } from './review-ledger.js';
import { insertReviewRun, markReviewRunPrepareFailed } from './review-trail.js';

const LEDGER_DAYS = 60;
const PRUNE_EVERY_MS = 6 * 3600_000;
let lastPruneAt = 0;

const trail: ReviewTrailWriter = {
  insertRun: insertReviewRun,
  markPrepareFailed: (runId, taskId, reason) =>
    markReviewRunPrepareFailed(runId, taskId, reason, new Date().toISOString()),
};

export function renderReviewLedger(items: readonly ReviewItem[]): string {
  if (items.length === 0) return '- None yet';
  return items
    .map((item) => {
      const reason = item.reason ? ` — ${item.reason}` : '';
      const regression = item.regression ? ' (regression)' : '';
      return `- ${item.createdAt.slice(0, 10)} [${item.status}] ${item.kind} \`${item.patternKey}\`${regression}: ${item.title}${reason}`;
    })
    .join('\n');
}

export const hermesSweepPhaseContribution: SweepPhaseContribution = {
  componentId: 'module:hermes',
  phases: [
    {
      id: 'hermes-prewake',
      point: 'before-wake',
      mode: 'inline',
      run: ({ session, agentGroup, inDb, sweepIntervalMs }) => {
        if (session.agent_group_id !== 'hermes_agent') return;
        const { install } = hermesHost.get();
        const stateDir = hermesStateDir(install);
        const now = new Date();
        settleHermesRuns(inDb, session.id, now);
        const ledger = listRecentReviewItems(new Date(now.getTime() - LEDGER_DAYS * 86400_000).toISOString());
        const result = prepareHermesDueTasks(inDb, {
          now,
          prepareBefore: new Date(now.getTime() + sweepIntervalMs),
          hermesGroupDir: path.resolve(install.groupsDir, agentGroup.folder),
          chronicleDbPath: path.resolve(install.dataDir, 'chronicle', 'chronicle.db'),
          userProfilePath: path.resolve(install.groupsDir, 'global', 'user-profile.md'),
          feedDbPath: path.resolve(install.dataDir, 'feed.db'),
          curationRulesPath: install.curationRulesPath(),
          sessionDigestDir: stateDir,
          sessionId: session.id,
          trail,
          reviewLedger: { markdown: renderReviewLedger(ledger), count: ledger.length },
          timezone: install.timezone,
        });
        if (now.getTime() - lastPruneAt >= PRUNE_EVERY_MS) {
          lastPruneAt = now.getTime();
          pruneHermesTrail(stateDir, now);
        }
        if (result.prepared > 0 || result.failed > 0) {
          log.info('Hermes prewake preparation complete', { sessionId: session.id, ...result });
        }
      },
    },
  ],
};
