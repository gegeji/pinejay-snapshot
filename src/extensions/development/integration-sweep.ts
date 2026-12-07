import type { WorkStore } from './store.js';

export interface BuildLanding {
  commit: string;
  match: 'tree' | 'patch';
  reviewedTree: string;
  integratedTree: string;
}

export interface IntegrationSweepDependencies {
  contains(revision: string): boolean;
  landing?(revision: string): BuildLanding | null;
  proposalExists(path: string): boolean;
}

export interface IntegrationSweepResult {
  closed: string[];
  refused: Array<{ id: string; reason: string }>;
}

export function awaitingIntegration(store: Pick<WorkStore, 'list'>) {
  return store.list({ status: 'awaiting-integration' }).filter((item) => item.kind !== 'mainline' && !item.pause);
}

export function closeDeployed(
  store: Pick<WorkStore, 'list' | 'complete'>,
  deps: IntegrationSweepDependencies,
): IntegrationSweepResult {
  const waiting = awaitingIntegration(store);
  const live = new Map<string, { landing: BuildLanding | null } | null>();
  const due = waiting.flatMap((item) => {
    const target = item.verificationRevision ?? item.revision;
    if (!target) return [];
    let running = live.get(target);
    if (running === undefined) {
      running = deps.contains(target) ? { landing: null } : null;
      if (!running && deps.landing) {
        const landing = deps.landing(target);
        if (landing) running = { landing };
      }
      live.set(target, running);
    }
    return running ? [{ item, target, landing: running.landing }] : [];
  });
  const result: IntegrationSweepResult = { closed: [], refused: [] };
  for (const { item, target, landing } of due) {
    const plan = item.design?.size === 'large' ? item.design.plan.split('#', 1)[0] : undefined;
    const proposal = plan?.startsWith('docs/proposals/') && deps.proposalExists(plan) ? { path: plan } : null;
    try {
      if (landing)
        store.complete(
          item.id,
          landing.commit,
          undefined,
          {
            reviewedRevision: target,
            reviewedTree: landing.reviewedTree,
            integratedTree: landing.integratedTree,
            match: landing.match,
          },
          proposal,
        );
      else store.complete(item.id, target, undefined, null, proposal);
      result.closed.push(item.id);
    } catch (error) {
      result.refused.push({ id: item.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

export function newRefusals(
  refused: IntegrationSweepResult['refused'],
  reported: Map<string, string>,
): IntegrationSweepResult['refused'] {
  const fresh = refused.filter((entry) => reported.get(entry.id) !== entry.reason);
  const current = new Set(refused.map((entry) => entry.id));
  for (const id of [...reported.keys()]) if (!current.has(id)) reported.delete(id);
  for (const entry of refused) reported.set(entry.id, entry.reason);
  return fresh;
}
