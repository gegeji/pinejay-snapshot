import type { DeliveryPolicy } from '../../shared/contracts/delivery-policy.js';
import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { getDb } from '../../shared/db/connection.js';
import { log } from '../../shared/log.js';
import { createNonOverlappingPeriodicTask } from '../../shared/runtime/non-overlapping-periodic-task.js';
import { bootstrapInspectionGroup, InspectionRunner, setInspectionRunner } from './inspection-runner.js';
import { inspectionBoardRoute } from './inspection-board-route.js';
import { inspectionContainerHandler } from './inspection-routes.js';
import {
  INSPECTION_GROUP,
  prepareInspectionSource,
  inspectionSourceMounts,
  type InspectionSource,
} from './inspection-source.js';

export const inspectionDeliveryPolicy: DeliveryPolicy = {
  componentId: 'problem-inspection',
  cancelBeforeAttempt: (_messageId, session) =>
    session.agent_group_id === INSPECTION_GROUP ? 'inspection-read-only' : null,
  afterContentParsed: async (input) => ({ decision: 'continue', ...input }),
  afterDestinationAuthorized: async (input) => ({ decision: 'continue', ...input }),
  beforeChannelSend: async (input) => ({ decision: 'continue', ...input }),
  completeAttempt: async () => undefined,
};

export const inspectionHostExtension = defineHostExtension({
  id: 'problem-inspection',
  capabilities: ['agent', 'sessions', 'board'],
  setup(api) {
    api.addDeliveryPolicy(inspectionDeliveryPolicy);
    api.declareFixedRuntimeGroups([INSPECTION_GROUP]);
    api.registerBoardRoute(inspectionBoardRoute);
    let source: InspectionSource | null = null;
    let runner: InspectionRunner | null = null;
    api.registerService({
      name: 'Inspection source and group',
      phase: 'prepare',
      failure: 'degrade',
      enabled: (context) => !context.rehearsal,
      start() {
        source = prepareInspectionSource(process.cwd(), api.install.dataDir);
        bootstrapInspectionGroup(api);
        runner = new InspectionRunner(api, source);
        setInspectionRunner(runner);
      },
      stop() {
        runner?.stop();
        setInspectionRunner(null);
      },
    });
    api.contributeContainerConfig({
      name: 'Inspection source',
      allowSharedData: (groupId) => groupId !== INSPECTION_GROUP,
      mounts: (context) => inspectionSourceMounts(context.agentGroupId, source),
    });
    api.registerContainerService({
      name: 'problem-inspection',
      pathPrefix: '/inspection',
      agentGroupIds: [INSPECTION_GROUP],
      urlEnv: 'PINEJAY_INSPECTION_URL',
      bearerEnv: 'PINEJAY_INSPECTION_BEARER',
      createHandler: ({ resolveBearerIdentity }) =>
        inspectionContainerHandler({
          db: getDb,
          source: () => source,
          resolveBearerIdentity,
          markDirty: () => api.board.markDirty('issues'),
          submitWorkReview: (run, value) => {
            if (!runner) throw new Error('Problem inspection is not running');
            return runner.submitWorkReview(run, value);
          },
          workReviewHistory: (run, file) => {
            if (!runner) throw new Error('Problem inspection is not running');
            return runner.workReviewHistory(run, file);
          },
        }),
    });
    api.registerService({
      name: 'Problem inspection scheduler',
      phase: 'background',
      failure: 'degrade',
      enabled: (context) => !context.rehearsal && !!runner,
      start() {
        const task = createNonOverlappingPeriodicTask({
          intervalMs: 10000,
          runImmediately: true,
          tick: async () => {
            try {
              runner?.maintain();
            } catch (error) {
              log.warn('Problem inspection tick failed', { error });
            }
          },
        });
        task.start();
        return task;
      },
      stop: (task) => task.stop(),
    });
  },
});
