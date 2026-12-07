/**
 * `addSweepPhases`: what the Host sweep does to one session around its wake
 * decision. Re-arming recurring tasks and the failed-task receipt are not
 * phases; the sweep runs them itself, the former before the after-wake phases.
 *
 * Merge rules:
 * - Phases: per point (before-wake, after-wake), run one after another in
 *   registration order, as a broadcast of side effects; no phase sees another
 *   phase's result. A background phase is started and tracked, not awaited.
 *   The built-in phases of one point touch disjoint state, so their order
 *   decides nothing; a feature whose phases must follow each other registers
 *   them in that order from its own `setup`.
 *
 *
 * Errors: a failing phase is recorded and the sweep goes on with
 * the next one. With no phases at a point, that point is skipped.
 */
import type {
  SweepExtensions,
  SweepPhaseContribution,
  SweepPhasePoint,
  SweepSessionContext,
  SweepSessionPhase,
} from '../../../shared/contracts/sweep-extension.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';

export function sweepApi(scope: ExtensionScope): ApiPart<'addSweepPhases'> {
  const ignore = () => undefined;
  return {
    addSweepPhases: (value) => {
      scope.ownComponent(value.componentId);
      scope.store.sweepPhases.push({
        ...value,
        phases: value.phases.map((phase) => {
          if (phase.mode === 'inline') {
            return {
              ...phase,
              run: (ctx: SweepSessionContext) =>
                scope.call(
                  `sweep/${phase.id}`,
                  { causationId: ctx.session.id, sessionId: ctx.session.id, agentGroupId: ctx.agentGroup.id },
                  false,
                  () => phase.run(ctx),
                  ignore,
                ),
            };
          }
          return {
            ...phase,
            start: (ctx: SweepSessionContext) => {
              const context = {
                causationId: ctx.session.id,
                sessionId: ctx.session.id,
                agentGroupId: ctx.agentGroup.id,
              };
              const work = scope.sync(`sweep/${phase.id}`, context, false, () => phase.start(ctx), ignore);
              return work ? scope.call(`sweep/${phase.id}`, context, false, () => work, ignore) : undefined;
            },
          };
        }),
      });
    },
  };
}

const POINTS: readonly SweepPhasePoint[] = ['before-wake', 'after-wake'];

export function composeSweepExtensions(contributions: readonly SweepPhaseContribution[]): SweepExtensions {
  const byPoint = new Map<SweepPhasePoint, SweepSessionPhase[]>(POINTS.map((point) => [point, []]));
  const seenComponents = new Set<string>();
  const seenQualified = new Set<string>();
  for (const contribution of contributions) {
    if (seenComponents.has(contribution.componentId)) {
      throw new Error(`Duplicate sweep phase component: ${contribution.componentId}`);
    }
    seenComponents.add(contribution.componentId);
    for (const phase of contribution.phases) {
      const qualified = `${contribution.componentId}/${phase.id}`;
      if (seenQualified.has(qualified)) throw new Error(`Duplicate sweep phase: ${qualified}`);
      seenQualified.add(qualified);
      const bucket = byPoint.get(phase.point);
      if (!bucket) throw new Error(`Sweep phase ${qualified} declares unknown point ${phase.point}`);
      const callable = phase.mode === 'inline' ? phase.run : phase.start;
      if (typeof callable !== 'function') {
        throw new Error(`Sweep phase ${qualified} declares mode ${phase.mode} but is not callable`);
      }
      bucket.push(phase);
    }
  }
  return Object.freeze({
    beforeWake: Object.freeze(byPoint.get('before-wake')!),
    afterWake: Object.freeze(byPoint.get('after-wake')!),
  });
}

export interface SweepPhaseRunnerDeps {
  trackWork: (work: Promise<unknown>) => unknown;
  warn: (message: string, fields: Record<string, unknown>) => void;
}

const PHASE_FAILED = 'Sweep phase failed; the session sweep continues';

export async function runSweepPhases(
  phases: readonly SweepSessionPhase[],
  ctx: SweepSessionContext,
  deps: SweepPhaseRunnerDeps,
): Promise<void> {
  if (phases.length === 0) return;
  for (const phase of phases) {
    try {
      if (phase.mode === 'inline') {
        await phase.run(ctx);
      } else {
        const work = phase.start(ctx);
        if (work) {
          deps.trackWork(
            work.catch((err: unknown) =>
              deps.warn(PHASE_FAILED, { sessionId: ctx.session.id, phaseId: phase.id, err }),
            ),
          );
        }
      }
    } catch (err) {
      deps.warn(PHASE_FAILED, { sessionId: ctx.session.id, phaseId: phase.id, err });
    }
  }
}
