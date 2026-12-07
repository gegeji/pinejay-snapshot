import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import type { HostInstall } from '../../shared/contracts/host-install.js';
import type { SweepJob } from '../../shared/contracts/host-service.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import { mailWakeSwitchOn, SOUL_MAIL_WAKE_SETTING } from '../soul/soul-wake.js';
import { createHermesDeliveryActionContribution } from './delivery-actions.js';
import { hermesGroupDir, hermesHost, hermesStateDir } from './host-context.js';
import { createHermesReviewCallback } from './review-callback.js';
import { createReviewDelivery, createSoulHandOffDelivery, ensureReviewChannel } from './review-channel.js';
import { createReviewPublishHandler } from './review-publish.js';
import { createReviewRunsBoardRoute } from './review-runs-board.js';
import { createReviewServiceHandler, HERMES_AGENT_GROUP_ID, REVIEW_SERVICE_PATH_PREFIX } from './review-service.js';
import {
  collectSessionDigest,
  defaultNmemCli,
  readSessionDigest,
  readThreadIndex,
  writeSessionDigest,
  writeThreadIndex,
  type NmemCli,
} from './session-digest.js';
import { hermesSweepPhaseContribution } from './sweep-phases.js';

const DIGEST_FROM_HOUR = 9;
const DIGEST_FRESH_HOURS = 20;
const RETRY_AFTER_MS = 30 * 60_000;

export function createSessionDigestJob(deps: { dir: string; timezone: string; cli: () => NmemCli }): SweepJob {
  let inFlight: Promise<void> | null = null;
  let lastAttempt = 0;
  return {
    name: 'hermes-session-digest',
    failureLabel: 'hermes session digest failed',
    watchdogMs: 45 * 60_000,
    run({ now, rehearsal }) {
      if (rehearsal || inFlight) return;
      if (localHour(now, deps.timezone) < DIGEST_FROM_HOUR) return;
      if (now.getTime() - lastAttempt < RETRY_AFTER_MS) return;
      const cached = safeRead(deps.dir, now);
      if (cached && now.getTime() - new Date(cached).getTime() < DIGEST_FRESH_HOURS * 3600_000) return;
      lastAttempt = now.getTime();
      inFlight = collectSessionDigest({ now, cli: deps.cli(), index: readThreadIndex(deps.dir) })
        .then(({ digest, index }) => {
          writeSessionDigest(deps.dir, digest);
          writeThreadIndex(deps.dir, index);
          log.info('hermes session digest collected', {
            threads: digest.threads.length,
            omitted: digest.omittedThreads,
            errors: digest.errors.length,
          });
        })
        .finally(() => {
          inFlight = null;
        });
      return inFlight;
    },
  };
}

function safeRead(dir: string, now: Date): string | null {
  try {
    const digest = readSessionDigest(dir, now);
    return 'missing' in digest ? null : digest.generatedAt;
  } catch {
    return null;
  }
}

function localHour(now: Date, timezone: string): number {
  return Number(
    new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(now),
  );
}

export function reviewRunUrl(board: HostInstall['runtimeBoard'], runId: string): string {
  const origin = board.publicOrigin.trim().replace(/\/+$/, '');
  const base = origin || `http://${board.bindHost}:${board.port}`;
  return `${base}/runtime/review-runs/${encodeURIComponent(runId)}`;
}

let reviewIdCounter = 0;
function newReviewId(): string {
  reviewIdCounter = (reviewIdCounter + 1) % 1296;
  return `hr-${Date.now().toString(36)}-${reviewIdCounter.toString(36).padStart(2, '0')}${Math.random().toString(36).slice(2, 6)}`;
}

export const hermesHostExtension = defineHostExtension({
  id: 'hermes',
  dependsOn: ['feeds', 'nmem'],
  capabilities: ['messages', 'sessions'],
  setup(api) {
    hermesHost.set({ install: api.install, settings: api.settings });
    const stateDir = hermesStateDir(api.install);
    const groupDir = hermesGroupDir(api.install);
    const publish = createReviewPublishHandler({
      delivery: createSoulHandOffDelivery({
        direct: createReviewDelivery(api),
        soulEnabled: () => api.isExtensionEnabled('soul'),
        wakesOn: () => mailWakeSwitchOn(api.settings.get(SOUL_MAIL_WAKE_SETTING)),
        recordEvent: recordRuntimeEvent,
      }),
      sessionDigestDir: stateDir,
      hermesGroupDir: groupDir,
      timezone: api.install.timezone,
      now: () => new Date(),
      newId: newReviewId,
      runUrl: (runId) => reviewRunUrl(api.install.runtimeBoard, runId),
    });
    api.registerEventKinds([
      {
        kind: 'hermes.review-handed',
        description: 'A Hermes review item was handed to Soul to judge instead of being sent.',
        successOnly: true,
      },
    ]);
    api.addDeliveryActions(createHermesDeliveryActionContribution(publish));
    api.addSweepPhases(hermesSweepPhaseContribution);
    api.registerSweepJob({
      name: 'hermes-review-channel',
      failureLabel: 'hermes review channel setup failed',
      run: ({ now }) => ensureReviewChannel(now),
    });
    api.registerSweepJob(
      createSessionDigestJob({
        dir: stateDir,
        timezone: api.install.timezone,
        cli: () => defaultNmemCli(api.settings),
      }),
    );
    api.registerChannelCallback(createHermesReviewCallback());
    api.registerContainerService({
      name: 'hermes-review',
      pathPrefix: REVIEW_SERVICE_PATH_PREFIX,
      urlEnv: 'NANOCLAW_HOST_HERMES_REVIEW_URL',
      bearerEnv: 'NANOCLAW_HOST_SERVICE_BEARER',
      agentGroupIds: [HERMES_AGENT_GROUP_ID],
      createHandler: ({ resolveBearerIdentity }) =>
        createReviewServiceHandler({
          resolveBearerIdentity,
          stateDir,
          legacyGroupDir: groupDir,
          now: () => new Date(),
        }),
    });
    api.registerBoardRoute(createReviewRunsBoardRoute());
  },
});
