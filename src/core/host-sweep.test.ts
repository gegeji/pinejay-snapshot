import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ABSOLUTE_CEILING_MS,
  CLAIM_STUCK_MS,
  parseSqliteUtc,
  resetStuckProcessingRows,
  syncCrashedAcks,
  maybeSweepAttachments,
  _testOnly_resetAttachmentSweepTimer,
  maybeRuntimeEventsPrune,
  _testOnly_resetRuntimeEventsPruneTimer,
  maybeAutoArchiveIdleGroups,
  _testOnly_resetGroupAutoArchiveTimer,
  maybeReclaimTransientRunSessions,
  _testOnly_resetTransientRunLifecycleTimer,
  _testOnly_beginSweepLifecycleTracking,
  _testOnly_isHostSweepRunning,
  runWithWatchdog,
  startHostSweep,
  stopHostSweep,
  _testOnly_sweepMaintenanceDeps,
  _testOnly_sweepSession,
  installSweepExtensions,
  decideStuckAction,
  shouldEmitContainerStateReadFailure,
  clearContainerStateReadFailure,
  rotateSkillUsageForGroup,
  type StuckDecision,
} from './host-sweep.js';
import {
  detectHostUnobservedInterval,
  eventLoopStallDetail,
  observableAgeMs,
  slowSweepDetail,
  SweepActivity,
} from './host-sweep-time.js';
import { builtInHostRegistrations } from './extension-runtime/built-in-registrations.js';
import { composeSweepExtensions } from './extension-runtime/hooks/sweep.js';
import { countLeftoverAcksBeforeSpawn } from './container/leftover-acks.js';
import { runSweepMaintenance, _testOnly_resetSweepMaintenance } from './extension-runtime/hooks/sweep-jobs.js';
import {
  EMAIL_TASK_WATCHDOG_MS,
  _testOnly_resetEmailMaintenance,
  _testOnly_resetEmailMaintenanceInMemoryOnly,
  runEmailMaintenance,
  takePendingEmailWork,
} from '../extensions/email/sweep-maintenance.js';
import {
  _testOnly_resetFeedMaintenanceState,
  runFeedFetchMaintenance,
  runFeedMaintenance,
  warnDailyAssembleBriefingGap,
} from '../extensions/feeds/sweep-maintenance.js';
const _testOnly_resetFeedFetchersTick = _testOnly_resetSweepMaintenance;
const _testOnly_resetFeedMaintenanceTick = _testOnly_resetFeedMaintenanceState;
const _testOnly_resetEmailTasksTickInMemoryOnly = _testOnly_resetEmailMaintenanceInMemoryOnly;
const _testOnly_resetEmailTasksTick = () => {
  _testOnly_resetEmailMaintenance();
  _testOnly_resetSweepMaintenance();
};
const tickFeedMaintenance = runFeedMaintenance;
function tickFeedFetchers(opts: Parameters<typeof runFeedFetchMaintenance>[0] = {}): void {
  runSweepMaintenance(
    [
      {
        componentId: 'feeds',
        id: 'feed-fetchers',
        failureLabel: 'feed orchestrator tick failed',
        run: () => runFeedFetchMaintenance(opts),
      },
    ],
    new Date(),
    _testOnly_sweepMaintenanceDeps,
  );
}
function tickEmailTasks(opts: Parameters<typeof runEmailMaintenance>[0] = {}): boolean {
  if (
    !runEmailMaintenance({
      isDeliveryBound: (id) =>
        Boolean(getDb().prepare('SELECT 1 FROM logical_channel_bindings WHERE logical_channel_id=? LIMIT 1').get(id)),
      ...opts,
    })
  )
    return false;
  const work = takePendingEmailWork();
  if (!work) return false;
  runSweepMaintenance(
    [
      {
        componentId: 'email',
        id: 'email-lane',
        watchdogMs: EMAIL_TASK_WATCHDOG_MS,
        failureLabel: 'email task tick failed',
        run: work,
      },
    ],
    opts.now ?? new Date(),
    _testOnly_sweepMaintenanceDeps,
  );
  return true;
}
import { closeDb, createAgentGroup, getAgentGroup, getDb, setAgentGroupArchived } from '../shared/db/index.js';
import {
  deleteOrphanProcessingClaims,
  getProcessingClaims,
  openInboundDbRaw,
  syncProcessingAcks,
} from '../shared/db/session-db.js';
import type { AgentGroup, Session } from '../shared/types.js';
import { createSession, getSession } from '../shared/db/sessions.js';
import { log } from '../shared/log.js';
import { rotateSkillUsageLog } from '../shared/skill-usage-rotation.js';
import {
  inboundDbPath,
  initSessionFolder,
  outboundDbPath,
  readHostOutboundPending,
} from './session/session-manager.js';
import type { HeartbeatSnapshot } from './session/session-heartbeat.js';
import { isContainerRunning, wakeContainer } from './container/container-runner.js';
import { insertTask } from './scheduling/db.js';
import { _testOnly_resetWakeHooks, installWakeHooks } from './container/request-wake.js';
import { notifyCronTaskFailure } from './scheduling/failure-notify.js';
import { openFeedDb, closeFeedDb } from '../extensions/feeds/db.js';
import {
  _resetAccountCooldownsForTest,
  EmailFetchRateLimitedError,
  fetchConfiguredEmails,
  type EmailAccountRunner,
} from '../extensions/email/fetcher.js';
import { runEmailFetchTask } from '../extensions/email/host-tasks.js';
import { selectPendingEmails } from '../extensions/email/queries.js';
import { getEmailFetchStarts } from '../extensions/feeds/digest-window-state.js';
import { TIMEZONE } from '../shared/config.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

const BASE = Date.parse('2026-04-20T12:00:00.000Z');
const CURRENT_INCARNATION = 'inc-current';

function claim(id: string, offsetMs: number, incarnationId: string | null = CURRENT_INCARNATION) {
  return {
    message_id: id,
    status_changed: new Date(BASE - offsetMs).toISOString(),
    incarnation_id: incarnationId,
  };
}

function okHeartbeat(lastSeenAtMs: number): HeartbeatSnapshot {
  return {
    status: 'ok',
    validForCurrentIncarnation: true,
    incarnationId: CURRENT_INCARNATION,
    startedAtMs: Math.min(lastSeenAtMs, BASE - 10_000),
    lastSeenAtMs,
  };
}

function missingHeartbeat(): HeartbeatSnapshot {
  return { status: 'missing', validForCurrentIncarnation: false };
}

function staleHeartbeat(lastSeenAtMs: number): HeartbeatSnapshot {
  return {
    status: 'stale-incarnation',
    validForCurrentIncarnation: false,
    incarnationId: 'inc-old',
    startedAtMs: Math.min(lastSeenAtMs, BASE - 60 * 60 * 1000),
    lastSeenAtMs,
  };
}

describe('detectHostUnobservedInterval', () => {
  it('detects a late callback from the last host checkpoint, not only from its due time', () => {
    const scheduledAtMs = BASE - 955_000;
    const dueAtMs = scheduledAtMs + 60_000;
    expect(detectHostUnobservedInterval(scheduledAtMs, dueAtMs, BASE)).toEqual({
      startMs: scheduledAtMs,
      endMs: BASE,
    });
    expect(detectHostUnobservedInterval(BASE - 60_500, BASE - 500, BASE)).toBeNull();
  });

  it('does not amplify a single second of ordinary timer jitter into a full sweep interval', () => {
    const scheduledAtMs = BASE - 61_100;
    const dueAtMs = scheduledAtMs + 60_000;
    const interval = detectHostUnobservedInterval(scheduledAtMs, dueAtMs, BASE);
    expect(interval).toEqual({ startMs: dueAtMs, endMs: BASE });
    expect(interval!.endMs - interval!.startMs).toBe(1_100);
  });

  it('still grants the full conservative interval once lag is large enough to plausibly be a real suspend', () => {
    const scheduledAtMs = BASE - 90_000;
    const dueAtMs = scheduledAtMs + 60_000;
    const interval = detectHostUnobservedInterval(scheduledAtMs, dueAtMs, BASE);
    expect(interval).toEqual({ startMs: scheduledAtMs, endMs: BASE });
  });
});

describe('decideStuckAction', () => {
  it('excludes host sleep from a processing claim age', () => {
    const claimedAgeMs = 955_000;
    const sleepMs = 938_000;
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: missingHeartbeat(),
      containerState: null,
      claims: [claim('darkwake-task', claimedAgeMs)],
      unobservedIntervals: [{ startMs: BASE - sleepMs, endMs: BASE }],
    });

    expect(res).toEqual({ action: 'ok' });
  });

  it('still kills a silent claim after its observable budget expires following sleep', () => {
    const claimedAgeMs = 1_015_000;
    const sleepMs = 938_000;
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: missingHeartbeat(),
      containerState: null,
      claims: [claim('still-stuck-after-wake', claimedAgeMs)],
      unobservedIntervals: [{ startMs: BASE - 998_000, endMs: BASE - 60_000 }],
    });

    expect(res).toEqual({
      action: 'kill-claim',
      messageId: 'still-stuck-after-wake',
      claimAgeMs: 77_000,
      toleranceMs: CLAIM_STUCK_MS,
      wallClockAgeMs: claimedAgeMs,
      unobservedMs: sleepMs,
    });
  });

  it('excludes overlapping unobserved intervals only once and clamps them to the age window', () => {
    expect(
      observableAgeMs(BASE, BASE - 100_000, [
        { startMs: BASE - 150_000, endMs: BASE - 60_000 },
        { startMs: BASE - 80_000, endMs: BASE + 10_000 },
      ]),
    ).toEqual({ ageMs: 0, wallClockAgeMs: 100_000, unobservedMs: 100_000 });
  });

  it('does not absolute-ceiling a heartbeat whose apparent age is host sleep', () => {
    expect(
      decideStuckAction({
        now: BASE,
        currentIncarnationId: CURRENT_INCARNATION,
        heartbeat: okHeartbeat(BASE - 40 * 60 * 1000),
        containerState: null,
        claims: [],
        unobservedIntervals: [{ startMs: BASE - 30 * 60 * 1000, endMs: BASE - 5 * 60 * 1000 }],
      }),
    ).toEqual({ action: 'ok' });
  });

  it('does not idle-reap a heartbeat-blind container whose process age is host sleep', () => {
    expect(
      decideStuckAction({
        now: BASE,
        currentIncarnationId: CURRENT_INCARNATION,
        heartbeat: missingHeartbeat(),
        containerState: null,
        claims: [],
        containerStartedAtMs: BASE - 40 * 60 * 1000,
        unobservedIntervals: [{ startMs: BASE - 35 * 60 * 1000, endMs: BASE }],
      }),
    ).toEqual({ action: 'ok' });
  });

  it('returns kill-ceiling when heartbeat older than 30 min', () => {
    const lastSeenAtMs = BASE - ABSOLUTE_CEILING_MS - 1_000;
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: okHeartbeat(lastSeenAtMs),
      containerState: null,
      claims: [],
    });
    expect(res.action).toBe('kill-ceiling');
    if (res.action !== 'kill-ceiling') return;
    expect(res.ceilingMs).toBe(ABSOLUTE_CEILING_MS);
    expect(res.heartbeatAgeMs).toBeGreaterThan(ABSOLUTE_CEILING_MS);
  });

  it('extends the ceiling when Bash has a declared timeout longer than 30 min', () => {
    const twoHrMs = 2 * 60 * 60 * 1000;
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: okHeartbeat(BASE - 45 * 60 * 1000),
      containerState: {
        current_tool: 'Bash',
        tool_declared_timeout_ms: twoHrMs,
        tool_started_at: new Date(BASE - 45 * 60 * 1000).toISOString(),
      },
      claims: [],
    });
    expect(res.action).toBe('ok');
  });

  it('does not kill review_fork after 61s when its declared budget is still active', () => {
    const reviewTimeoutMs = 90_000;
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: missingHeartbeat(),
      containerState: {
        current_tool: 'review_fork',
        tool_declared_timeout_ms: reviewTimeoutMs,
        tool_started_at: new Date(BASE - 61_000).toISOString(),
      },
      claims: [claim('review-msg', 61_000)],
    });

    expect(res).toEqual({ action: 'ok' });
  });

  it('kills review_fork only after its declared budget is exceeded', () => {
    const reviewTimeoutMs = 90_000;
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: missingHeartbeat(),
      containerState: {
        current_tool: 'review_fork',
        tool_declared_timeout_ms: reviewTimeoutMs,
        tool_started_at: new Date(BASE - reviewTimeoutMs - 1).toISOString(),
      },
      claims: [claim('review-msg', reviewTimeoutMs + 1)],
    });

    expect(res).toEqual({
      action: 'kill-claim',
      messageId: 'review-msg',
      claimAgeMs: reviewTimeoutMs + 1,
      toleranceMs: reviewTimeoutMs,
    });
  });

  it('returns kill-claim after 60s when no trusted in-flight timeout exists', () => {
    const claimedAgeMs = CLAIM_STUCK_MS + 10_000;
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: okHeartbeat(BASE - claimedAgeMs - 5_000),
      containerState: null,
      claims: [claim('msg-1', claimedAgeMs)],
    });
    expect(res.action).toBe('kill-claim');
    if (res.action !== 'kill-claim') return;
    expect(res.messageId).toBe('msg-1');
    expect(res.toleranceMs).toBe(CLAIM_STUCK_MS);
  });

  it('ignores untrusted or malformed declared operation timeouts', () => {
    for (const containerState of [
      {
        current_tool: 'Read',
        tool_declared_timeout_ms: 10 * 60 * 1000,
        tool_started_at: new Date(BASE - CLAIM_STUCK_MS - 1).toISOString(),
      },
      {
        current_tool: 'review_fork',
        tool_declared_timeout_ms: Number.POSITIVE_INFINITY,
        tool_started_at: new Date(BASE - CLAIM_STUCK_MS - 1).toISOString(),
      },
      {
        current_tool: 'Bash',
        tool_declared_timeout_ms: -1,
        tool_started_at: new Date(BASE - CLAIM_STUCK_MS - 1).toISOString(),
      },
    ]) {
      const res = decideStuckAction({
        now: BASE,
        currentIncarnationId: CURRENT_INCARNATION,
        heartbeat: missingHeartbeat(),
        containerState,
        claims: [claim('msg-1', CLAIM_STUCK_MS + 1)],
      });
      expect(res.action).toBe('kill-claim');
    }
  });

  it('widens per-claim tolerance for a running Bash with long timeout', () => {
    const tenMinMs = 10 * 60 * 1000;
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: okHeartbeat(BASE - 5 * 60 * 1000 - 5_000),
      containerState: {
        current_tool: 'Bash',
        tool_declared_timeout_ms: tenMinMs,
        tool_started_at: new Date(BASE - 5 * 60 * 1000).toISOString(),
      },
      claims: [claim('msg-1', 5 * 60 * 1000)],
    });
    expect(res.action).toBe('ok');
  });

  it('reaps a heartbeat-blind idle container past the process-age ceiling', () => {
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: missingHeartbeat(),
      containerState: null,
      claims: [],
      containerStartedAtMs: BASE - ABSOLUTE_CEILING_MS - 60_000,
    });
    expect(res.action).toBe('kill-idle');
    if (res.action !== 'kill-idle') return;
    expect(res.ceilingMs).toBe(ABSOLUTE_CEILING_MS);
    expect(res.ageMs).toBeGreaterThan(ABSOLUTE_CEILING_MS);
  });

  it('does not reap a young heartbeat-blind container (fresh spawn mid-first-turn)', () => {
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: missingHeartbeat(),
      containerState: null,
      claims: [],
      containerStartedAtMs: BASE - 5 * 60 * 1000,
    });
    expect(res.action).toBe('ok');
  });

  it('does not idle-reap when a recent claim proves active work (heartbeat-blind provider)', () => {
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: missingHeartbeat(),
      containerState: null,
      claims: [claim('msg-1', 5_000)],
      containerStartedAtMs: BASE - 40 * 60 * 1000,
    });
    expect(res.action).toBe('ok');
  });

  it('reaps a stale-incarnation container once its own process age exceeds the ceiling', () => {
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: {
        status: 'stale-incarnation',
        validForCurrentIncarnation: false,
        incarnationId: 'inc-old',
        startedAtMs: BASE - 90 * 60 * 1000,
        lastSeenAtMs: BASE - 90 * 60 * 1000,
      },
      containerState: null,
      claims: [],
      containerStartedAtMs: BASE - ABSOLUTE_CEILING_MS - 10_000,
    });
    expect(res.action).toBe('kill-idle');
  });

  it('does not kill a fresh spawn that inherited a stale sidecar', () => {
    const res = decideStuckAction({
      now: BASE,
      currentIncarnationId: CURRENT_INCARNATION,
      heartbeat: {
        status: 'stale-incarnation',
        validForCurrentIncarnation: false,
        incarnationId: 'inc-old',
        startedAtMs: BASE - 60 * 60 * 1000,
        lastSeenAtMs: BASE - 60 * 60 * 1000,
      },
      containerState: null,
      claims: [],
      containerStartedAtMs: BASE - 3_000,
    });
    expect(res.action).toBe('ok');
  });

  it.each<{
    name: string;
    heartbeat: HeartbeatSnapshot;
    claims: Array<ReturnType<typeof claim>>;
    currentIncarnationId?: string | null;
    expected: StuckDecision['action'];
  }>([
    {
      name: 'returns ok when heartbeat is fresh and no claims',
      heartbeat: okHeartbeat(BASE - 5_000),
      claims: [],
      expected: 'ok',
    },
    {
      name: 'skips the ceiling check when no heartbeat file exists (fresh container not yet ticked)',
      heartbeat: missingHeartbeat(),
      claims: [],
      expected: 'ok',
    },
    {
      name: 'kills on claim-stuck when heartbeat is absent and a claim has aged past tolerance',
      heartbeat: missingHeartbeat(),
      claims: [claim('msg-1', CLAIM_STUCK_MS + 5_000)],
      expected: 'kill-claim',
    },
    {
      name: 'does not kill when heartbeat has been touched since the claim',
      heartbeat: okHeartbeat(BASE - 2_000),
      claims: [claim('msg-1', CLAIM_STUCK_MS + 10_000)],
      expected: 'ok',
    },
    {
      name: 'does not kill when claim age is below tolerance',
      heartbeat: okHeartbeat(BASE - CLAIM_STUCK_MS - 10_000),
      claims: [claim('msg-1', 5_000)],
      expected: 'ok',
    },
    {
      name: 'ignores claims with unparseable timestamps',
      heartbeat: okHeartbeat(BASE - 5_000),
      claims: [{ message_id: 'x', status_changed: 'not-a-date', incarnation_id: CURRENT_INCARNATION }],
      expected: 'ok',
    },
    {
      name: 'does not kill a fresh incarnation because of a stale heartbeat from an old incarnation',
      heartbeat: staleHeartbeat(BASE - 60 * 60 * 1000),
      claims: [],
      expected: 'ok',
    },
    {
      name: 'still kills an old claim when only a stale old-incarnation heartbeat exists',
      heartbeat: staleHeartbeat(BASE - 2_000),
      claims: [claim('msg-1', CLAIM_STUCK_MS + 5_000)],
      currentIncarnationId: null,
      expected: 'kill-claim',
    },
    {
      name: 'ignores an old-incarnation claim when judging the current running container',
      heartbeat: missingHeartbeat(),
      claims: [claim('msg-1', CLAIM_STUCK_MS + 5_000, 'inc-old')],
      expected: 'ok',
    },
    {
      name: 'still judges a claim whose incarnation is unknown',
      heartbeat: missingHeartbeat(),
      claims: [claim('msg-1', CLAIM_STUCK_MS + 5_000, null)],
      expected: 'kill-claim',
    },
  ])('$name', ({ heartbeat, claims, currentIncarnationId = CURRENT_INCARNATION, expected }) => {
    expect(decideStuckAction({ now: BASE, currentIncarnationId, heartbeat, containerState: null, claims }).action).toBe(
      expected,
    );
  });
});

describe('shouldEmitContainerStateReadFailure', () => {
  it('emits the first failure, then suppresses a repeat of the same message on later ticks', () => {
    const sessionId = `sess-dedup-repeat-${Date.now()}`;
    expect(shouldEmitContainerStateReadFailure(sessionId, 'attempt to write a readonly database')).toBe(true);
    for (let i = 0; i < 10; i++) {
      expect(shouldEmitContainerStateReadFailure(sessionId, 'attempt to write a readonly database')).toBe(false);
    }
  });

  it('re-emits when the error message changes (a genuinely different failure)', () => {
    const sessionId = `sess-dedup-change-${Date.now()}`;
    expect(shouldEmitContainerStateReadFailure(sessionId, 'attempt to write a readonly database')).toBe(true);
    expect(shouldEmitContainerStateReadFailure(sessionId, 'database disk image is malformed')).toBe(true);
  });

  it('re-emits fresh after a successful read clears the entry', () => {
    const sessionId = `sess-dedup-clear-${Date.now()}`;
    expect(shouldEmitContainerStateReadFailure(sessionId, 'attempt to write a readonly database')).toBe(true);
    expect(shouldEmitContainerStateReadFailure(sessionId, 'attempt to write a readonly database')).toBe(false);
    clearContainerStateReadFailure(sessionId);
    expect(shouldEmitContainerStateReadFailure(sessionId, 'attempt to write a readonly database')).toBe(true);
  });

  it('tracks sessions independently — one session failing does not suppress another', () => {
    const sessionA = `sess-dedup-a-${Date.now()}`;
    const sessionB = `sess-dedup-b-${Date.now()}`;
    expect(shouldEmitContainerStateReadFailure(sessionA, 'attempt to write a readonly database')).toBe(true);
    expect(shouldEmitContainerStateReadFailure(sessionB, 'attempt to write a readonly database')).toBe(true);
  });
});

describe('email task tick', () => {
  beforeEach(() => {
    _testOnly_resetEmailTasksTick();
  });

  it('runs fetch and digest in the same digest window, then gates repeated runs', async () => {
    const db = {} as Database.Database;
    const getDb = vi.fn(() => db);
    const runFetchTask = vi.fn().mockResolvedValue({ inserted: 1, urgent: 0 });
    const runDigest = vi.fn().mockResolvedValue({ delivered: 1, platformMessageId: 'msg-1' });
    const loadConfig = vi.fn(() => ({
      accounts: [
        {
          id: 'gmail',
          type: 'gmail' as const,
          label: 'Gmail',
          credentialsDir: '/tmp/gmail',
        },
      ],
      urgent: { urgent_senders: ['school'], urgent_keywords: ['deadline'] },
      delivery: { logical_channel: 'email-digest' },
    }));

    expect(
      tickEmailTasks({
        now: new Date('2026-05-09T01:05:00.000Z'),
        timezone: EMAIL_LOCAL_TZ,
        getDb,
        loadConfig,
        runFetchTask,
        runDigest,
        isDeliveryBound: () => true,
        digestJitterMinute: () => 0,
      }),
    ).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));

    expect(runFetchTask).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        accounts: loadConfig().accounts,
        delivery: { logical_channel: 'email-digest' },
        urgent: { urgent_senders: ['school'], urgent_keywords: ['deadline'] },
      }),
    );
    expect(runFetchTask.mock.calls[0]?.[1].since.toISOString()).toBe('2026-05-08T01:05:00.000Z');
    expect(runDigest).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ logicalChannelId: 'email-digest', windowKey: expect.any(String) }),
    );

    expect(
      tickEmailTasks({
        now: new Date('2026-05-09T01:30:00.000Z'),
        timezone: EMAIL_LOCAL_TZ,
        getDb,
        loadConfig,
        runFetchTask,
        runDigest,
        isDeliveryBound: () => true,
        digestJitterMinute: () => 0,
      }),
    ).toBe(false);
  });

  it('delays each scheduled digest window by the selected jitter minute', async () => {
    const runFetchTask = vi.fn().mockResolvedValue({ inserted: 0, urgent: 0 });
    const runDigest = vi.fn().mockResolvedValue({ delivered: 0, platformMessageId: undefined });
    const loadConfig = () => ({
      accounts: [
        {
          id: 'gmail',
          type: 'gmail' as const,
          label: 'Gmail',
          credentialsDir: '/tmp/gmail',
        },
      ],
      urgent: { urgent_senders: [], urgent_keywords: [] },
      delivery: { logical_channel: 'email-digest' },
    });

    expect(
      tickEmailTasks({
        now: new Date('2026-05-09T00:50:00.000Z'),
        timezone: EMAIL_LOCAL_TZ,
        getDb: () => ({}) as Database.Database,
        loadConfig,
        runFetchTask,
        runDigest,
        isDeliveryBound: () => true,
        digestJitterMinute: () => 20,
      }),
    ).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    runDigest.mockClear();

    expect(
      tickEmailTasks({
        now: new Date('2026-05-09T01:10:00.000Z'),
        timezone: EMAIL_LOCAL_TZ,
        getDb: () => ({}) as Database.Database,
        loadConfig,
        runFetchTask,
        runDigest,
        isDeliveryBound: () => true,
        digestJitterMinute: () => 20,
      }),
    ).toBe(false);
    expect(runDigest).not.toHaveBeenCalled();

    expect(
      tickEmailTasks({
        now: new Date('2026-05-09T01:20:00.000Z'),
        timezone: EMAIL_LOCAL_TZ,
        getDb: () => ({}) as Database.Database,
        loadConfig,
        runFetchTask,
        runDigest,
        isDeliveryBound: () => true,
        digestJitterMinute: () => 20,
      }),
    ).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));

    expect(runDigest).toHaveBeenCalledTimes(1);
  });

  it('runs the 30 minute fetch lane outside digest windows', async () => {
    const runFetchTask = vi.fn().mockResolvedValue({ inserted: 0, urgent: 0 });
    const runDigest = vi.fn().mockResolvedValue({ delivered: 0, platformMessageId: undefined });
    const loadConfig = vi.fn(() => ({
      accounts: [
        {
          id: 'imap',
          type: 'imap' as const,
          label: 'IMAP',
          host: 'imap.example.test',
          port: 993,
          user: 'me@example.test',
          passwordFile: '/tmp/password',
          tls: true,
        },
      ],
      urgent: { urgent_senders: [], urgent_keywords: [] },
      delivery: { logical_channel: 'email-digest' },
    }));

    expect(
      tickEmailTasks({
        now: new Date('2026-05-09T02:15:00.000Z'),
        timezone: EMAIL_LOCAL_TZ,
        getDb: () => ({}) as Database.Database,
        loadConfig,
        runFetchTask,
        runDigest,
        isDeliveryBound: () => true,
      }),
    ).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));

    expect(runFetchTask).toHaveBeenCalledTimes(1);
    expect(runDigest).not.toHaveBeenCalled();
  });

  it('continues fetching but suppresses push lanes when delivery is not bound', async () => {
    const runFetchTask = vi.fn().mockResolvedValue({ inserted: 0, urgent: 0 });
    const runDigest = vi.fn().mockResolvedValue({ delivered: 0, platformMessageId: undefined });

    expect(
      tickEmailTasks({
        now: new Date('2026-05-09T01:05:00.000Z'),
        timezone: EMAIL_LOCAL_TZ,
        getDb: () => ({}) as Database.Database,
        loadConfig: () => ({
          accounts: [
            {
              id: 'gmail',
              type: 'gmail',
              label: 'Gmail',
              credentialsDir: '/tmp/gmail',
            },
          ],
          urgent: { urgent_senders: [], urgent_keywords: [] },
          delivery: { logical_channel: 'email-digest' },
        }),
        runFetchTask,
        runDigest,
        isDeliveryBound: () => false,
        digestJitterMinute: () => 0,
      }),
    ).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));

    expect(runFetchTask).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ delivery: null }));
    expect(runDigest).not.toHaveBeenCalled();

    expect(
      tickEmailTasks({
        now: new Date('2026-05-09T01:10:00.000Z'),
        timezone: EMAIL_LOCAL_TZ,
        getDb: () => ({}) as Database.Database,
        loadConfig: () => ({
          accounts: [
            {
              id: 'gmail',
              type: 'gmail',
              label: 'Gmail',
              credentialsDir: '/tmp/gmail',
            },
          ],
          urgent: { urgent_senders: [], urgent_keywords: [] },
          delivery: { logical_channel: 'email-digest' },
        }),
        runFetchTask,
        runDigest,
        isDeliveryBound: () => false,
        digestJitterMinute: () => 0,
      }),
    ).toBe(false);
  });

  it('re-enqueues digest work in the same window after the first attempt fails', async () => {
    const err = new Error('container runtime unavailable after task enqueue');
    const errorLog = vi.spyOn(log, 'error').mockImplementation(() => undefined);
    const runFetchTask = vi.fn().mockResolvedValue({ inserted: 0, urgent: 0 });
    const runDigest = vi.fn().mockRejectedValueOnce(err).mockResolvedValue({ queued: 1, taskId: 'email-digest-1' });
    const loadConfig = () => ({
      accounts: [
        {
          id: 'gmail',
          type: 'gmail' as const,
          label: 'Gmail',
          credentialsDir: '/tmp/gmail',
        },
      ],
      urgent: { urgent_senders: [], urgent_keywords: [] },
      delivery: { logical_channel: 'email-digest' },
    });

    try {
      expect(
        tickEmailTasks({
          now: new Date('2026-05-09T11:00:00.000Z'),
          timezone: EMAIL_LOCAL_TZ,
          getDb: () => ({}) as Database.Database,
          loadConfig,
          runFetchTask,
          runDigest,
          isDeliveryBound: () => true,
          digestJitterMinute: () => 0,
        }),
      ).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));

      expect(runDigest).toHaveBeenCalledTimes(1);
      expect(errorLog).toHaveBeenCalledWith('email task tick failed', { err });

      expect(
        tickEmailTasks({
          now: new Date('2026-05-09T11:01:00.000Z'),
          timezone: EMAIL_LOCAL_TZ,
          getDb: () => ({}) as Database.Database,
          loadConfig,
          runFetchTask,
          runDigest,
          isDeliveryBound: () => true,
          digestJitterMinute: () => 0,
        }),
      ).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(runDigest).toHaveBeenCalledTimes(2);

      expect(
        tickEmailTasks({
          now: new Date('2026-05-09T11:02:00.000Z'),
          timezone: EMAIL_LOCAL_TZ,
          getDb: () => ({}) as Database.Database,
          loadConfig,
          runFetchTask,
          runDigest,
          isDeliveryBound: () => true,
          digestJitterMinute: () => 0,
        }),
      ).toBe(false);
      expect(runDigest).toHaveBeenCalledTimes(2);
    } finally {
      errorLog.mockRestore();
    }
  });
});

describe('feed orchestrator host-sweep wiring', () => {
  function waitForFeedTickStartup(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  beforeEach(() => {
    _testOnly_resetFeedFetchersTick();
  });

  it('ticks feed fetchers with the feed database', async () => {
    const db = {} as Database.Database;
    const tick = vi.fn().mockResolvedValue(undefined);
    const getDb = vi.fn(() => db);

    tickFeedFetchers({ getDb, tick });
    await waitForFeedTickStartup();

    expect(getDb).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledWith(db, expect.objectContaining({ onDeadTransition: expect.any(Function) }));
  });

  it('defers feed DB open and tick startup until after host-sweep can schedule its next timer', async () => {
    const getDb = vi.fn(() => ({}) as Database.Database);
    const tick = vi.fn().mockResolvedValue(undefined);

    expect(tickFeedFetchers({ getDb, tick })).toBeUndefined();

    expect(getDb).not.toHaveBeenCalled();
    expect(tick).not.toHaveBeenCalled();

    await waitForFeedTickStartup();

    expect(getDb).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledOnce();
  });

  it('skips overlapping feed ticks while a previous one is still running', async () => {
    let resolveTick!: () => void;
    const tick = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveTick = resolve;
        }),
    );

    tickFeedFetchers({ getDb: () => ({}) as Database.Database, tick });
    tickFeedFetchers({ getDb: () => ({}) as Database.Database, tick });

    await waitForFeedTickStartup();
    expect(tick).toHaveBeenCalledOnce();
    resolveTick();
    await Promise.resolve();
  });

  it('waits for an accepted deferred feed tick before host-sweep stops', async () => {
    _testOnly_beginSweepLifecycleTracking();
    let resolveTick!: () => void;
    const tick = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveTick = resolve;
        }),
    );

    tickFeedFetchers({ getDb: () => ({}) as Database.Database, tick });
    const stopping = stopHostSweep();
    startHostSweep();
    expect(_testOnly_isHostSweepRunning()).toBe(false);
    let stopped = false;
    void stopping.then(() => {
      stopped = true;
    });

    await waitForFeedTickStartup();
    await Promise.resolve();
    expect(tick).toHaveBeenCalledOnce();
    expect(stopped).toBe(false);

    resolveTick();
    await stopping;
    expect(stopped).toBe(true);
  });

  it('logs feed tick failures without throwing', async () => {
    const err = new Error('feed db unavailable');
    const warn = vi.spyOn(log, 'error').mockImplementation(() => undefined);

    try {
      await expect(
        Promise.resolve(
          tickFeedFetchers({
            getDb: () => ({}) as Database.Database,
            tick: vi.fn().mockRejectedValue(err),
          }),
        ),
      ).resolves.toBeUndefined();

      await waitForFeedTickStartup();
      expect(warn).toHaveBeenCalledWith('feed orchestrator tick failed', { err });
    } finally {
      warn.mockRestore();
    }
  });

  it('starts a new feed tick after a failed tick releases the guard', async () => {
    const err = new Error('feed db unavailable');
    const warn = vi.spyOn(log, 'error').mockImplementation(() => undefined);
    const tick = vi.fn().mockRejectedValueOnce(err).mockResolvedValueOnce(undefined);

    try {
      tickFeedFetchers({
        getDb: () => ({}) as Database.Database,
        tick,
      });
      await waitForFeedTickStartup();

      tickFeedFetchers({
        getDb: () => ({}) as Database.Database,
        tick,
      });
      await waitForFeedTickStartup();

      expect(tick).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith('feed orchestrator tick failed', { err });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('Hermes prewake sweep', () => {
  it('prepares due Hermes tasks even when the container is already running', async () => {
    const group = {
      id: 'hermes_agent',
      name: 'Hermes Agent',
      folder: 'hermes_agent',
      created_at: now(),
    };
    createAgentGroup(group);
    const sessionId = 'sess-hermes-running';
    createSession({
      id: sessionId,
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'running',
      last_active: now(),
      created_at: now(),
    });
    initSessionFolder(group.id, sessionId);

    const inPath = inboundDbPath(group.id, sessionId);
    const inDb = openInboundDbRaw(inPath);
    insertTask(inDb, {
      id: 'hermes-weekly-self-understanding',
      processAfter: '2026-05-09T09:00:00.000Z',
      recurrence: '0 10 * * 0',
      platformId: null,
      channelType: null,
      threadId: null,
      content: JSON.stringify({ prompt: 'seed', script: null }),
    });
    inDb.close();

    vi.mocked(isContainerRunning).mockReturnValue(true);
    vi.mocked(wakeContainer).mockClear();

    const session = getSession(sessionId);
    expect(session).toBeTruthy();
    await _testOnly_sweepSession(session!);

    const readDb = openInboundDbRaw(inPath);
    const row = readDb
      .prepare('SELECT content FROM messages_in WHERE id = ?')
      .get('hermes-weekly-self-understanding') as {
      content: string;
    };
    readDb.close();
    const content = JSON.parse(row.content) as { hermes_bundle_path?: string; hermes_run_dir?: string };

    expect(content.hermes_bundle_path).toContain('weekly-bundle.md');
    expect(content.hermes_run_dir).toContain('runs');
    expect(wakeContainer).not.toHaveBeenCalled();
  });
});

describe('dead-container claim recovery before replacement wake', () => {
  it('backs off an abandoned processing claim before a new container can receive it', async () => {
    const group = {
      id: 'crash-recovery-agent',
      name: 'Crash Recovery Agent',
      folder: 'crash-recovery-agent',
      created_at: now(),
    };
    createAgentGroup(group);
    const sessionId = 'sess-crash-recovery';
    createSession({
      id: sessionId,
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    initSessionFolder(group.id, sessionId);

    const inDb = openInboundDbRaw(inboundDbPath(group.id, sessionId));
    inDb
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, content)
         VALUES ('abandoned-claim', 1, 'chat', datetime('now'), 'pending', 0, '{}')`,
      )
      .run();
    inDb.close();

    const outDb = openOutboundDbWritable(outboundDbPath(group.id, sessionId));
    outDb
      .prepare(
        `INSERT INTO processing_ack (message_id, status, status_changed, incarnation_id)
         VALUES ('abandoned-claim', 'processing', datetime('now'), 'inc-dead')`,
      )
      .run();
    outDb.close();

    vi.mocked(isContainerRunning).mockReturnValue(false);
    vi.mocked(wakeContainer).mockClear();

    await _testOnly_sweepSession(getSession(sessionId)!);

    expect(wakeContainer).not.toHaveBeenCalled();
    const readInbound = openInboundDbRaw(inboundDbPath(group.id, sessionId));
    const row = readInbound
      .prepare(`SELECT status, tries, process_after FROM messages_in WHERE id = 'abandoned-claim'`)
      .get() as { status: string; tries: number; process_after: string | null };
    readInbound.close();
    expect(row).toMatchObject({ status: 'pending', tries: 1 });
    expect(row.process_after).not.toBeNull();
  });

  it('parks a fail-closed abandoned claim before a replacement can receive it', async () => {
    const group = {
      id: 'crash-recovery-park-agent',
      name: 'Crash Recovery Park Agent',
      folder: 'crash-recovery-park-agent',
      created_at: now(),
    };
    createAgentGroup(group);
    const sessionId = 'sess-crash-recovery-park';
    createSession({
      id: sessionId,
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    initSessionFolder(group.id, sessionId);

    const inDb = openInboundDbRaw(inboundDbPath(group.id, sessionId));
    inDb
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, content)
         VALUES ('abandoned-park-claim', 1, 'task', datetime('now'), 'pending', 0, ?)`,
      )
      .run(JSON.stringify({ prompt: 'high-risk write', replayPolicy: 'park' }));
    inDb.close();

    const outDb = openOutboundDbWritable(outboundDbPath(group.id, sessionId));
    outDb
      .prepare(
        `INSERT INTO processing_ack (message_id, status, status_changed, incarnation_id)
         VALUES ('abandoned-park-claim', 'processing', datetime('now'), 'inc-dead')`,
      )
      .run();
    outDb.close();

    vi.mocked(isContainerRunning).mockReturnValue(false);
    vi.mocked(wakeContainer).mockClear();

    await _testOnly_sweepSession(getSession(sessionId)!);

    expect(wakeContainer).not.toHaveBeenCalled();
    const readInbound = openInboundDbRaw(inboundDbPath(group.id, sessionId));
    const row = readInbound
      .prepare(`SELECT status, tries, process_after FROM messages_in WHERE id = 'abandoned-park-claim'`)
      .get() as { status: string; tries: number; process_after: string | null };
    readInbound.close();
    expect(row).toEqual({ status: 'paused', tries: 0, process_after: null });
  });
});

describe('crashed turn replay through the sweep', () => {
  function crashedTaskSession(sessionId: string): { groupId: string; sessionId: string } {
    const group = {
      id: `${sessionId}-agent`,
      name: 'Crash Replay Agent',
      folder: `${sessionId}-agent`,
      created_at: now(),
    };
    createAgentGroup(group);
    createSession({
      id: sessionId,
      agent_group_id: group.id,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    initSessionFolder(group.id, sessionId);

    const inDb = openInboundDbRaw(inboundDbPath(group.id, sessionId));
    inDb
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, content)
         VALUES ('crashed-task', 1, 'task', datetime('now'), 'pending', 0, '{}')`,
      )
      .run();
    inDb.close();

    const outDb = openOutboundDbWritable(outboundDbPath(group.id, sessionId));
    outDb
      .prepare(
        `INSERT INTO processing_ack (message_id, status, status_changed, incarnation_id)
         VALUES ('crashed-task', 'crashed', datetime('now'), 'inc-exited')`,
      )
      .run();
    outDb.close();
    return { groupId: group.id, sessionId };
  }

  function readTask(groupId: string, sessionId: string): { status: string; tries: number; process_after: string } {
    const db = openInboundDbRaw(inboundDbPath(groupId, sessionId));
    const row = db.prepare(`SELECT status, tries, process_after FROM messages_in WHERE id = 'crashed-task'`).get() as {
      status: string;
      tries: number;
      process_after: string;
    };
    db.close();
    return row;
  }

  function ackStatus(groupId: string, sessionId: string): string | undefined {
    const db = openOutboundDbWritable(outboundDbPath(groupId, sessionId));
    const row = db.prepare(`SELECT status FROM processing_ack WHERE message_id = 'crashed-task'`).get() as
      { status: string } | undefined;
    db.close();
    return row?.status;
  }

  it('counts a crash once, then wakes a fresh container when the backoff expires', async () => {
    const { groupId, sessionId } = crashedTaskSession('sess-crash-replay');
    vi.mocked(isContainerRunning).mockReturnValue(false);
    vi.mocked(wakeContainer).mockClear();

    await _testOnly_sweepSession(getSession(sessionId)!);

    expect(wakeContainer).not.toHaveBeenCalled();
    expect(readTask(groupId, sessionId)).toMatchObject({ status: 'pending', tries: 1 });
    expect(ackStatus(groupId, sessionId)).toBeUndefined();

    const inDb = openInboundDbRaw(inboundDbPath(groupId, sessionId));
    inDb
      .prepare(`UPDATE messages_in SET process_after = ? WHERE id = 'crashed-task'`)
      .run(new Date(Date.now() - 1000).toISOString());
    inDb.close();

    await _testOnly_sweepSession(getSession(sessionId)!);

    expect(wakeContainer).toHaveBeenCalledTimes(1);
    expect(readTask(groupId, sessionId)).toMatchObject({ status: 'pending', tries: 1 });
  });

  it('still ends the budget of a failed ack when routing wakes each new container before a sweep', () => {
    const { groupId, sessionId } = crashedTaskSession('sess-failed-routing-wake');
    const session = getSession(sessionId)!;
    const withOutbound = (work: (db: Database.Database) => void) => {
      const db = openOutboundDbWritable(outboundDbPath(groupId, sessionId));
      try {
        work(db);
      } finally {
        db.close();
      }
    };
    const ackFailed = () =>
      withOutbound((db) =>
        db
          .prepare(
            `INSERT OR REPLACE INTO processing_ack (message_id, status, status_changed, incarnation_id)
             VALUES ('crashed-task', 'failed', datetime('now'), 'inc-exited')`,
          )
          .run(),
      );
    const clearLeftoverAcks = () =>
      withOutbound((db) =>
        db.prepare("DELETE FROM processing_ack WHERE status IN ('processing', 'failed', 'crashed')").run(),
      );
    ackFailed();

    let attempts = 1;
    for (let wake = 0; wake < 20; wake++) {
      countLeftoverAcksBeforeSpawn(session);
      clearLeftoverAcks();
      if (readTask(groupId, sessionId).status !== 'pending') break;
      const inDb = openInboundDbRaw(inboundDbPath(groupId, sessionId));
      inDb
        .prepare(`UPDATE messages_in SET process_after = ? WHERE id = 'crashed-task'`)
        .run(new Date(Date.now() - 1000).toISOString());
      inDb.close();
      attempts++;
      ackFailed();
    }

    expect(readTask(groupId, sessionId)).toMatchObject({ status: 'failed', tries: 5 });
    expect(attempts).toBe(6);
  });

  it('leaves the crash uncounted while a container still runs for the session', async () => {
    const { groupId, sessionId } = crashedTaskSession('sess-crash-live');
    vi.mocked(isContainerRunning).mockReturnValue(true);
    vi.mocked(wakeContainer).mockClear();

    await _testOnly_sweepSession(getSession(sessionId)!);

    expect(readTask(groupId, sessionId)).toMatchObject({ status: 'pending', tries: 0 });
    expect(ackStatus(groupId, sessionId)).toBe('crashed');
    expect(wakeContainer).not.toHaveBeenCalled();
    vi.mocked(isContainerRunning).mockReturnValue(false);
  });
});

describe('host-sweep wakes through the wake layer', () => {
  function seedGroupWithSession(groupId: string, sessionId: string): void {
    createAgentGroup({ id: groupId, name: groupId, folder: groupId, created_at: now() });
    createSession({
      id: sessionId,
      agent_group_id: groupId,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'idle',
      last_active: now(),
      created_at: now(),
    });
    initSessionFolder(groupId, sessionId);
  }

  function recordWakes(): Array<{ reason: string; target: string | null }> {
    const seen: Array<{ reason: string; target: string | null }> = [];
    installWakeHooks({
      beforeWake: async (context) => {
        seen.push({ reason: context.reason, target: context.target?.messageId ?? null });
        return [];
      },
      observe: async () => undefined,
    });
    return seen;
  }

  afterEach(() => _testOnly_resetWakeHooks());

  it('runs before_wake for the due task with reason sweep, then wakes the container', async () => {
    seedGroupWithSession('chronicle_agent', 'sess-sweep-wake');
    const inDb = openInboundDbRaw(inboundDbPath('chronicle_agent', 'sess-sweep-wake'));
    insertTask(inDb, {
      id: 'cron-task-1',
      processAfter: '2026-05-09T09:00:00.000Z',
      recurrence: '0 */2 * * *',
      platformId: null,
      channelType: null,
      threadId: null,
      content: JSON.stringify({ prompt: 'cron compile', script: null }),
    });
    inDb.close();
    const seen = recordWakes();
    vi.mocked(isContainerRunning).mockReturnValue(false);
    vi.mocked(wakeContainer).mockClear();

    await _testOnly_sweepSession(getSession('sess-sweep-wake')!);

    expect(seen).toEqual([{ reason: 'sweep', target: 'cron-task-1' }]);
    expect(wakeContainer).toHaveBeenCalledTimes(1);
  });

  it('re-arms a completed recurring task with no sweep extension installed', async () => {
    installSweepExtensions({ beforeWake: [], afterWake: [] });
    seedGroupWithSession('chronicle_agent', 'sess-sweep-rearm');
    const path = inboundDbPath('chronicle_agent', 'sess-sweep-rearm');
    const inDb = openInboundDbRaw(path);
    insertTask(inDb, {
      id: 'series-rearm',
      processAfter: '2026-05-09T09:00:00.000Z',
      recurrence: '0 */2 * * *',
      platformId: null,
      channelType: null,
      threadId: null,
      content: JSON.stringify({ prompt: 'cron compile', script: null }),
    });
    inDb.prepare("UPDATE messages_in SET status='completed' WHERE id='series-rearm'").run();
    inDb.close();
    vi.mocked(isContainerRunning).mockReturnValue(true);

    await _testOnly_sweepSession(getSession('sess-sweep-rearm')!);

    const readDb = openInboundDbRaw(path);
    const rows = readDb
      .prepare("SELECT id, status, recurrence FROM messages_in WHERE series_id='series-rearm' ORDER BY seq")
      .all() as Array<{ id: string; status: string; recurrence: string | null }>;
    readDb.close();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: 'series-rearm', status: 'completed', recurrence: null });
    expect(rows[1]).toMatchObject({ status: 'pending', recurrence: '0 */2 * * *' });
  });

  it('re-arms before the after-wake extension phases run', async () => {
    const seenByPhase: number[] = [];
    installSweepExtensions({
      beforeWake: [],
      afterWake: [
        {
          id: 'order-probe',
          point: 'after-wake',
          mode: 'inline',
          run: ({ inDb }) => {
            seenByPhase.push(
              (
                inDb.prepare("SELECT COUNT(*) AS n FROM messages_in WHERE series_id='series-order'").get() as {
                  n: number;
                }
              ).n,
            );
          },
        },
      ],
    });
    seedGroupWithSession('chronicle_agent', 'sess-sweep-order');
    const inDb = openInboundDbRaw(inboundDbPath('chronicle_agent', 'sess-sweep-order'));
    insertTask(inDb, {
      id: 'series-order',
      processAfter: '2026-05-09T09:00:00.000Z',
      recurrence: '0 */2 * * *',
      platformId: null,
      channelType: null,
      threadId: null,
      content: JSON.stringify({ prompt: 'cron compile', script: null }),
    });
    inDb.prepare("UPDATE messages_in SET status='completed' WHERE id='series-order'").run();
    inDb.close();
    vi.mocked(isContainerRunning).mockReturnValue(true);

    await _testOnly_sweepSession(getSession('sess-sweep-order')!);

    expect(seenByPhase).toEqual([2]);
  });

  it('prepares nothing and wakes nothing on a tick with no due row', async () => {
    seedGroupWithSession('chronicle_agent', 'sess-sweep-empty');
    const seen = recordWakes();
    vi.mocked(isContainerRunning).mockReturnValue(false);
    vi.mocked(wakeContainer).mockClear();

    await _testOnly_sweepSession(getSession('sess-sweep-empty')!);

    expect(seen).toEqual([]);
    expect(wakeContainer).not.toHaveBeenCalled();
  });
});

const EMAIL_LOCAL_TZ = 'Asia/Singapore';

const { TEST_DATA_DIR, TEST_GROUPS_DIR } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('path') as typeof import('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('os') as typeof import('os');
  const dir = nodePath.join(nodeOs.tmpdir(), 'nanoclaw-sweep-test');
  return { TEST_DATA_DIR: dir, TEST_GROUPS_DIR: nodePath.join(dir, 'groups') };
});

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return {
    ...actual,
    DATA_DIR: TEST_DATA_DIR,
    GROUPS_DIR: TEST_GROUPS_DIR,
  };
});

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
  getActiveContainerIncarnation: vi.fn().mockReturnValue(null),
  getActiveContainerStartedAt: vi.fn().mockReturnValue(null),
  isTrustedTimeoutTool: (tool: string) => tool === 'Bash' || tool === 'review_fork',
}));

function now() {
  return new Date().toISOString();
}

function seedCompletedHumanChat(inDb: Database.Database, id = 'human-chat'): void {
  inDb
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, content, series_id, trigger)
       VALUES (?, 2, 'chat', ?, 'completed', '{"text":"hello"}', ?, 1)`,
    )
    .run(id, now(), id);
}

function seedHumanChatMessages(inDb: Database.Database, count: number, startSeq = 2): number {
  const stmt = inDb.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, content, series_id, trigger)
     VALUES (?, ?, 'chat', ?, 'completed', '{"text":"hello"}', ?, 1)`,
  );
  let seq = startSeq;
  for (let i = 0; i < count; i++, seq++) {
    stmt.run(`human-chat-${seq}`, seq, now(), `human-chat-${seq}`);
  }
  return seq - 1;
}

function openOutboundDbWritable(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  db.pragma('journal_mode = DELETE');
  return db;
}

beforeEach(() => {
  if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  fs.mkdirSync(TEST_GROUPS_DIR, { recursive: true });

  installSweepExtensions(composeSweepExtensions(builtInHostRegistrations.sweepPhases));

  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true });
});

describe('syncCrashedAcks', () => {
  const session = { id: 'sess-crash', agent_group_id: 'feed_intel' } as Session;

  function dbs() {
    const inDb = new Database(':memory:');

    inDb.exec(
      `CREATE TABLE messages_in (
        id TEXT PRIMARY KEY,
        kind TEXT,
        status TEXT,
        tries INTEGER DEFAULT 0,
        process_after TEXT,
        content TEXT,
        recurrence TEXT,
        platform_id TEXT,
        channel_type TEXT,
        thread_id TEXT
      )`,
    );
    inDb.exec(
      `CREATE TABLE session_routing (
        id INTEGER PRIMARY KEY,
        platform_id TEXT,
        channel_type TEXT,
        thread_id TEXT
      )`,
    );
    const outDb = new Database(':memory:');
    outDb.exec(`CREATE TABLE processing_ack (message_id TEXT PRIMARY KEY, status TEXT, status_changed TEXT)`);
    return { inDb, outDb };
  }

  function dbsWithCrashColumns() {
    const { inDb, outDb } = dbs();
    outDb.exec('ALTER TABLE processing_ack ADD COLUMN crash_classification TEXT');
    outDb.exec('ALTER TABLE processing_ack ADD COLUMN crash_message TEXT');
    return { inDb, outDb };
  }

  function crash(outDb: Database.Database, id: string) {
    outDb
      .prepare("INSERT INTO processing_ack (message_id, status, status_changed) VALUES (?, 'crashed', datetime('now'))")
      .run(id);
  }

  function ackOf(outDb: Database.Database, id: string): string | undefined {
    const row = outDb.prepare('SELECT status FROM processing_ack WHERE message_id=?').get(id) as
      { status: string } | undefined;
    return row?.status;
  }

  function crashUpstream(outDb: Database.Database, id: string, classification: string, message: string) {
    outDb
      .prepare(
        'INSERT INTO processing_ack (message_id, status, status_changed, crash_classification, crash_message)' +
          " VALUES (?, 'crashed', datetime('now'), ?, ?)",
      )
      .run(id, classification, message);
  }

  beforeEach(() => {
    createAgentGroup({
      id: 'feed_intel',
      name: 'Feed',
      folder: 'feed_intel',
      created_at: now(),
    });
  });

  it('backs off a crashed pending row (tries++ + future process_after), never folding it to completed', () => {
    const { inDb, outDb } = dbs();
    inDb.prepare("INSERT INTO messages_in (id, status, tries) VALUES ('m1','pending',0)").run();
    crash(outDb, 'm1');

    syncCrashedAcks(inDb, outDb, session, outDb);

    const row = inDb.prepare("SELECT status, tries, process_after FROM messages_in WHERE id='m1'").get() as {
      status: string;
      tries: number;
      process_after: string | null;
    };
    expect(row.status).toBe('pending');
    expect(row.tries).toBe(1);
    expect(row.process_after).toBeTruthy();
    expect(parseSqliteUtc(row.process_after!)).toBeGreaterThan(Date.now());
    expect(ackOf(outDb, 'm1')).toBeUndefined();
    inDb.close();
    outDb.close();
  });

  it('sends the failure receipt to the task destination at the ceiling, with no sweep extension installed', () => {
    installSweepExtensions({ beforeWake: [], afterWake: [] });
    const { inDb, outDb } = dbs();
    inDb
      .prepare(
        "INSERT INTO messages_in (id, kind, status, tries, content, platform_id, channel_type) VALUES ('cron-ceiling','task','pending',5,?,'chat-1','telegram')",
      )
      .run(JSON.stringify({ prompt: 'weekly digest' }));
    crash(outDb, 'cron-ceiling');

    syncCrashedAcks(inDb, outDb, session, outDb);

    const row = inDb.prepare("SELECT status FROM messages_in WHERE id='cron-ceiling'").get() as { status: string };
    expect(row.status).toBe('failed');
    const sent = readHostOutboundPending(session.agent_group_id, session.id);
    expect(sent).toHaveLength(1);
    expect(sent[0].message).toMatchObject({ platform_id: 'chat-1', channel_type: 'telegram' });
    expect(sent[0].message.content).toContain('没有完成');
    expect(sent[0].message.content).toContain('weekly digest');
    inDb.close();
    outDb.close();
  });

  it('retries a crashed task, then fails it at the ceiling without a chat destination', () => {
    const { inDb, outDb } = dbs();
    inDb
      .prepare(`INSERT INTO session_routing (id, platform_id, channel_type, thread_id) VALUES (1, NULL, NULL, NULL)`)
      .run();
    inDb
      .prepare(
        "INSERT INTO messages_in (id, kind, status, tries, content, platform_id, channel_type) VALUES ('crashed-task','task','pending',0,?,NULL,NULL)",
      )
      .run(JSON.stringify({ requireReceipt: true }));
    crash(outDb, 'crashed-task');

    syncCrashedAcks(inDb, outDb, session, outDb);

    const row = inDb.prepare("SELECT status, tries, process_after FROM messages_in WHERE id='crashed-task'").get() as {
      status: string;
      tries: number;
      process_after: string | null;
    };
    expect(row.status).toBe('pending');
    expect(row.status).not.toBe('paused');
    expect(row.tries).toBe(1);
    expect(parseSqliteUtc(row.process_after!)).toBeGreaterThan(Date.now());
    expect(readHostOutboundPending(session.agent_group_id, session.id)).toHaveLength(0);

    inDb.prepare("UPDATE messages_in SET tries=5, process_after=NULL WHERE id='crashed-task'").run();
    crash(outDb, 'crashed-task');
    syncCrashedAcks(inDb, outDb, session, outDb);

    const terminal = inDb.prepare("SELECT status, tries FROM messages_in WHERE id='crashed-task'").get() as {
      status: string;
      tries: number;
    };
    expect(terminal).toEqual({ status: 'failed', tries: 5 });
    expect(readHostOutboundPending(session.agent_group_id, session.id)).toHaveLength(0);
    inDb.close();
    outDb.close();
  });

  it('retries a failed attempt instead of folding it into completed, and fails it visibly at the ceiling', () => {
    const { inDb, outDb } = dbs();
    inDb.prepare("INSERT INTO messages_in (id, status, tries) VALUES ('failed-attempt','pending',0)").run();
    outDb
      .prepare(
        "INSERT INTO processing_ack (message_id, status, status_changed) VALUES ('failed-attempt', 'failed', datetime('now'))",
      )
      .run();

    syncProcessingAcks(inDb, outDb);
    expect(
      (inDb.prepare("SELECT status FROM messages_in WHERE id='failed-attempt'").get() as { status: string }).status,
    ).toBe('pending');

    syncCrashedAcks(inDb, outDb, session, outDb);
    const retried = inDb.prepare("SELECT status, tries FROM messages_in WHERE id='failed-attempt'").get() as {
      status: string;
      tries: number;
    };
    expect(retried).toEqual({ status: 'pending', tries: 1 });
    expect(ackOf(outDb, 'failed-attempt')).toBeUndefined();

    inDb.prepare("UPDATE messages_in SET tries=5, process_after=NULL WHERE id='failed-attempt'").run();
    outDb
      .prepare(
        "INSERT INTO processing_ack (message_id, status, status_changed) VALUES ('failed-attempt', 'failed', datetime('now'))",
      )
      .run();
    syncCrashedAcks(inDb, outDb, session, outDb);
    expect(
      (inDb.prepare("SELECT status FROM messages_in WHERE id='failed-attempt'").get() as { status: string }).status,
    ).toBe('failed');
    const detail = JSON.parse(
      (
        getDb()
          .prepare(
            "SELECT detail_json FROM runtime_events WHERE kind='schedule.task-failed-after-max-retries'" +
              " AND json_extract(detail_json,'$.messageId')='failed-attempt'",
          )
          .get() as { detail_json: string }
      ).detail_json,
    ) as Record<string, unknown>;
    expect(detail.reason).toBe('turn-failed');
    expect(detail.tries).toBe(5);
    inDb.close();
    outDb.close();
  });

  it.each([
    { name: 'an outbound.db without crash-cause columns', id: 'm2', withCrashColumns: false },
    { name: 'a crash with no upstream attribution', id: 'up3', withCrashColumns: true },
  ])('marks the row failed once tries reaches MAX_TRIES ($name)', ({ id, withCrashColumns }) => {
    const { inDb, outDb } = withCrashColumns ? dbsWithCrashColumns() : dbs();
    inDb.prepare("INSERT INTO messages_in (id, status, tries) VALUES (?,'pending',5)").run(id);
    crash(outDb, id);

    syncCrashedAcks(inDb, outDb, session, outDb);

    expect((inDb.prepare('SELECT status FROM messages_in WHERE id=?').get(id) as { status: string }).status).toBe(
      'failed',
    );
    inDb.close();
    outDb.close();
  });

  it('rides out an upstream crash past the ordinary ceiling instead of going terminal', () => {
    const { inDb, outDb } = dbsWithCrashColumns();
    inDb.prepare("INSERT INTO messages_in (id, status, tries) VALUES ('up1','pending',5)").run();
    crashUpstream(outDb, 'up1', 'capacity', 'Selected model is at capacity. Please try a different model.');

    syncCrashedAcks(inDb, outDb, session, outDb);

    const row = inDb.prepare("SELECT status, tries, process_after FROM messages_in WHERE id='up1'").get() as {
      status: string;
      tries: number;
      process_after: string | null;
    };
    expect(row.status).toBe('pending');
    expect(row.tries).toBe(6);
    expect(parseSqliteUtc(row.process_after!) - Date.now()).toBeGreaterThan(20 * 60 * 1000);
    inDb.close();
    outDb.close();
  });

  it('still fails an upstream crash at its own ceiling, naming the provider cause', () => {
    const { inDb, outDb } = dbsWithCrashColumns();
    inDb.prepare("INSERT INTO messages_in (id, status, tries) VALUES ('up2','pending',7)").run();
    crashUpstream(outDb, 'up2', 'capacity', 'Selected model is at capacity. Please try a different model.');

    syncCrashedAcks(inDb, outDb, session, outDb);

    expect((inDb.prepare("SELECT status FROM messages_in WHERE id='up2'").get() as { status: string }).status).toBe(
      'failed',
    );
    const detail = JSON.parse(
      (
        getDb()
          .prepare(
            "SELECT detail_json FROM runtime_events WHERE kind='schedule.task-failed-after-max-retries'" +
              " AND json_extract(detail_json,'$.messageId')='up2'",
          )
          .get() as { detail_json: string }
      ).detail_json,
    ) as Record<string, unknown>;
    expect(detail.upstreamClassification).toBe('capacity');
    expect(detail.upstreamMessage).toBe('Selected model is at capacity. Please try a different model.');
    expect(detail.maxTries).toBe(7);
    inDb.close();
    outDb.close();
  });

  function driveOneCrashRound(
    inDb: Database.Database,
    outDb: Database.Database,
    id: string,
    crashAgain: () => void,
  ): { status: string; tries: number; delayMs: number } {
    syncCrashedAcks(inDb, outDb, session, outDb);
    expect(ackOf(outDb, id)).toBeUndefined();
    const row = inDb.prepare('SELECT status, tries, process_after FROM messages_in WHERE id=?').get(id) as {
      status: string;
      tries: number;
      process_after: string | null;
    };
    const delayMs = row.process_after ? parseSqliteUtc(row.process_after) - Date.now() : 0;
    inDb.prepare('UPDATE messages_in SET process_after=NULL WHERE id=?').run(id);
    if (row.status === 'pending') crashAgain();
    return { status: row.status, tries: row.tries, delayMs };
  }

  it('rides out a 30-minute outage without exhausting the budget or going terminal', () => {
    const { inDb, outDb } = dbsWithCrashColumns();
    inDb.prepare("INSERT INTO messages_in (id, status, tries) VALUES ('out1','pending',0)").run();
    crashUpstream(outDb, 'out1', 'network', 'API Error: Connection refused');

    const OUTAGE_MS = 30 * 60 * 1000;
    let elapsedMs = 0;
    let rounds = 0;
    while (elapsedMs <= OUTAGE_MS) {
      const round = driveOneCrashRound(inDb, outDb, 'out1', () =>
        crashUpstream(outDb, 'out1', 'network', 'API Error: Connection refused'),
      );
      expect(round.status).toBe('pending');
      elapsedMs += round.delayMs;
      rounds += 1;
      expect(rounds).toBeLessThan(20);
    }
    const surviving = inDb.prepare("SELECT status, tries FROM messages_in WHERE id='out1'").get() as {
      status: string;
      tries: number;
    };
    expect(surviving.status).toBe('pending');
    expect(rounds).toBeLessThanOrEqual(3);
    expect(surviving.tries).toBe(rounds);

    outDb.prepare("UPDATE processing_ack SET status='completed' WHERE message_id='out1'").run();
    syncProcessingAcks(inDb, outDb);
    expect((inDb.prepare("SELECT status FROM messages_in WHERE id='out1'").get() as { status: string }).status).toBe(
      'completed',
    );
    inDb.close();
    outDb.close();
  });

  it('spends about a day on an upstream outage before giving up, not several', () => {
    const { inDb, outDb } = dbsWithCrashColumns();
    inDb.prepare("INSERT INTO messages_in (id, status, tries) VALUES ('win1','pending',0)").run();
    crashUpstream(outDb, 'win1', 'capacity', 'Selected model is at capacity. Please try a different model.');

    let totalMs = 0;
    let rounds = 0;
    for (;;) {
      const round = driveOneCrashRound(inDb, outDb, 'win1', () =>
        crashUpstream(outDb, 'win1', 'capacity', 'Selected model is at capacity. Please try a different model.'),
      );
      if (round.status === 'failed') break;
      totalMs += round.delayMs;
      rounds += 1;
      expect(rounds).toBeLessThan(20);
    }
    expect(totalMs).toBeGreaterThan(12 * 60 * 60 * 1000);
    expect(totalMs).toBeLessThan(36 * 60 * 60 * 1000);
    inDb.close();
    outDb.close();
  });

  it('drops back to the tight ceiling when a row past it stops being attributable upstream', () => {
    const { inDb, outDb } = dbsWithCrashColumns();
    inDb.prepare("INSERT INTO messages_in (id, status, tries) VALUES ('mix1','pending',6)").run();
    crashUpstream(outDb, 'mix1', 'network', 'API Error: Connection refused');
    syncCrashedAcks(inDb, outDb, session, outDb);
    expect((inDb.prepare("SELECT status FROM messages_in WHERE id='mix1'").get() as { status: string }).status).toBe(
      'pending',
    );

    inDb.prepare("UPDATE messages_in SET process_after=NULL WHERE id='mix1'").run();
    crash(outDb, 'mix1');
    syncCrashedAcks(inDb, outDb, session, outDb);
    expect((inDb.prepare("SELECT status FROM messages_in WHERE id='mix1'").get() as { status: string }).status).toBe(
      'failed',
    );
    inDb.close();
    outDb.close();
  });

  it('is idempotent: a row already backed off into the future is not bumped again', () => {
    const { inDb, outDb } = dbs();
    const future = new Date(Date.now() + 60_000).toISOString();
    inDb.prepare("INSERT INTO messages_in (id, status, tries, process_after) VALUES ('m3','pending',2,?)").run(future);
    crash(outDb, 'm3');

    syncCrashedAcks(inDb, outDb, session, outDb);

    expect((inDb.prepare("SELECT tries FROM messages_in WHERE id='m3'").get() as { tries: number }).tries).toBe(2);
    expect(ackOf(outDb, 'm3')).toBeUndefined();
    inDb.close();
    outDb.close();
  });

  it('ignores a non-pending row (a crash later superseded by a completion)', () => {
    const { inDb, outDb } = dbs();
    inDb.prepare("INSERT INTO messages_in (id, status, tries) VALUES ('m4','completed',0)").run();
    crash(outDb, 'm4');

    syncCrashedAcks(inDb, outDb, session, outDb);

    const row = inDb.prepare("SELECT status, tries FROM messages_in WHERE id='m4'").get() as {
      status: string;
      tries: number;
    };
    expect(row.status).toBe('completed');
    expect(row.tries).toBe(0);
    inDb.close();
    outDb.close();
  });

  it("parks a crashed row declaring replayPolicy:'park' instead of retrying it", () => {
    const { inDb, outDb } = dbs();
    inDb
      .prepare("INSERT INTO messages_in (id, status, tries, content) VALUES ('m5','pending',0,?)")
      .run(JSON.stringify({ prompt: 'send the digest', replayPolicy: 'park' }));
    crash(outDb, 'm5');

    syncCrashedAcks(inDb, outDb, session, outDb);

    const row = inDb.prepare("SELECT status, tries, process_after FROM messages_in WHERE id='m5'").get() as {
      status: string;
      tries: number;
      process_after: string | null;
    };
    expect(row.status).toBe('paused');
    expect(row.tries).toBe(0);
    expect(row.process_after).toBeNull();

    inDb.prepare("UPDATE messages_in SET status='pending' WHERE id='m5'").run();
    syncCrashedAcks(inDb, outDb, session, outDb);
    expect((inDb.prepare("SELECT status FROM messages_in WHERE id='m5'").get() as { status: string }).status).toBe(
      'pending',
    );
    inDb.close();
    outDb.close();
  });

  it('treats absent or corrupt content as replay (a chat row can never be stranded by parsing)', () => {
    const { inDb, outDb } = dbs();
    inDb.prepare("INSERT INTO messages_in (id, status, tries, content) VALUES ('m6','pending',0,'not-json')").run();
    crash(outDb, 'm6');

    syncCrashedAcks(inDb, outDb, session, outDb);

    expect((inDb.prepare("SELECT status FROM messages_in WHERE id='m6'").get() as { status: string }).status).toBe(
      'pending',
    );
    inDb.close();
    outDb.close();
  });
});

describe('resetStuckProcessingRows replay policy', () => {
  const session = { id: 'sess-stuck', agent_group_id: 'feed_intel' } as Session;

  beforeEach(() => {
    createAgentGroup({
      id: 'feed_intel',
      name: 'Feed',
      folder: 'feed_intel',
      created_at: now(),
    });
  });

  it("parks a stuck row declaring replayPolicy:'park' on the stuck-claim path too", () => {
    const inDb = new Database(':memory:');
    inDb.exec(
      `CREATE TABLE messages_in (id TEXT PRIMARY KEY, status TEXT, tries INTEGER DEFAULT 0, process_after TEXT, content TEXT)`,
    );
    const outDb = new Database(':memory:');
    outDb.exec(`CREATE TABLE processing_ack (message_id TEXT PRIMARY KEY, status TEXT, status_changed TEXT)`);
    inDb
      .prepare("INSERT INTO messages_in (id, status, tries, content) VALUES ('s1','pending',1,?)")
      .run(JSON.stringify({ prompt: 'mail run', replayPolicy: 'park' }));
    outDb
      .prepare(
        "INSERT INTO processing_ack (message_id, status, status_changed) VALUES ('s1','processing',datetime('now'))",
      )
      .run();

    resetStuckProcessingRows(inDb, outDb, session, 'container not running', outDb);

    const row = inDb.prepare("SELECT status, tries FROM messages_in WHERE id='s1'").get() as {
      status: string;
      tries: number;
    };
    expect(row.status).toBe('paused');
    expect(row.tries).toBe(1);
    inDb.close();
    outDb.close();
  });
});

describe('attachment sweep throttle', () => {
  beforeEach(() => {
    _testOnly_resetAttachmentSweepTimer();
  });

  it('runs once per ATTACHMENT_SWEEP_INTERVAL_MS, then skips until interval elapses', () => {
    let calls = 0;
    const fakeSweep = () => {
      calls++;
      return { deletedFolders: [], totalBytesBefore: 0, totalBytesAfter: 0 };
    };
    const t0 = Date.now();
    maybeSweepAttachments({ now: t0, sweepImpl: fakeSweep });
    maybeSweepAttachments({ now: t0 + 60_000, sweepImpl: fakeSweep });
    expect(calls).toBe(1);
    maybeSweepAttachments({ now: t0 + 60 * 60 * 1000 + 1, sweepImpl: fakeSweep });
    expect(calls).toBe(2);
  });
});

describe('runtime_events prune gate', () => {
  beforeEach(() => {
    _testOnly_resetRuntimeEventsPruneTimer();
  });

  it('prunes once per day, then skips until the interval elapses', () => {
    const cutoffs: Date[] = [];
    const fakePrune = (cutoff: Date) => {
      cutoffs.push(cutoff);
      return 3;
    };
    const t0 = Date.now();
    maybeRuntimeEventsPrune({ now: t0, pruneImpl: fakePrune });
    maybeRuntimeEventsPrune({ now: t0 + 60_000, pruneImpl: fakePrune });
    expect(cutoffs).toHaveLength(1);
    maybeRuntimeEventsPrune({ now: t0 + 24 * 60 * 60 * 1000 + 1, pruneImpl: fakePrune });
    expect(cutoffs).toHaveLength(2);
  });

  it('passes a 30-day-old cutoff computed from `now`', () => {
    const cutoffs: Date[] = [];
    const fakePrune = (cutoff: Date) => {
      cutoffs.push(cutoff);
      return 0;
    };
    const t0 = Date.parse('2026-08-02T00:00:00.000Z');
    maybeRuntimeEventsPrune({ now: t0, pruneImpl: fakePrune });
    expect(cutoffs).toHaveLength(1);
    expect(cutoffs[0].toISOString()).toBe('2026-07-03T00:00:00.000Z');
  });

  it('does not advance the gate when the prune impl throws, so the next tick retries', () => {
    let calls = 0;
    const throwingPrune = () => {
      calls++;
      throw new Error('db locked');
    };
    const okPrune = () => {
      calls++;
      return 0;
    };
    const t0 = Date.now();
    maybeRuntimeEventsPrune({ now: t0, pruneImpl: throwingPrune });
    expect(calls).toBe(1);
    maybeRuntimeEventsPrune({ now: t0 + 60_000, pruneImpl: okPrune });
    expect(calls).toBe(2);
  });
});

describe('transient run session reclaim gate', () => {
  beforeEach(() => {
    _testOnly_resetTransientRunLifecycleTimer();
  });

  const emptyResult = {
    closed: [],
    deleted: [],
    bytesFreed: 0,
    refused: [],
    archived: [],
    archiveFailed: [],
    deferred: 0,
  };

  it('runs once per day and records one audit event when anything changed', () => {
    let passes = 0;
    const audits: unknown[] = [];
    const apply = () => {
      passes++;
      return { ...emptyResult, closed: ['sess-a'], deleted: ['sess-b'], bytesFreed: 10 };
    };
    const t0 = Date.now();
    const deps = { planImpl: () => [], applyImpl: apply, recordAuditImpl: (e: unknown) => audits.push(e) as never };
    maybeReclaimTransientRunSessions({ now: t0, ...deps });
    maybeReclaimTransientRunSessions({ now: t0 + 60_000, ...deps });
    expect(passes).toBe(1);
    expect(audits).toHaveLength(1);
    maybeReclaimTransientRunSessions({ now: t0 + 24 * 60 * 60 * 1000 + 1, ...deps });
    expect(passes).toBe(2);
  });

  it('reruns on the next tick while deletions are deferred, and after a failure', () => {
    let passes = 0;
    const t0 = Date.now();
    const deferred = () => {
      passes++;
      return { ...emptyResult, deleted: ['sess-a'], deferred: 5 };
    };
    const deps = { planImpl: () => [], recordAuditImpl: () => undefined as never };
    maybeReclaimTransientRunSessions({ now: t0, applyImpl: deferred, ...deps });
    maybeReclaimTransientRunSessions({ now: t0 + 60_000, applyImpl: deferred, ...deps });
    expect(passes).toBe(2);

    _testOnly_resetTransientRunLifecycleTimer();
    const throwing = () => {
      passes++;
      throw new Error('disk busy');
    };
    maybeReclaimTransientRunSessions({ now: t0, applyImpl: throwing, ...deps });
    maybeReclaimTransientRunSessions({ now: t0 + 60_000, applyImpl: throwing, ...deps });
    expect(passes).toBe(4);
  });
});

function fakeGroup(overrides: Partial<AgentGroup> & { id: string }): AgentGroup {
  return {
    name: overrides.id,
    folder: overrides.id,
    created_at: '2026-01-01T00:00:00.000Z',
    archived_at: null,
    ...overrides,
  };
}

describe('maybeAutoArchiveIdleGroups', () => {
  beforeEach(() => {
    _testOnly_resetGroupAutoArchiveTimer();
  });

  it('archives a group whose last usage_turns row is more than 30 days old', () => {
    const now = Date.parse('2026-08-03T00:00:00.000Z');
    const group = fakeGroup({ id: 'g-idle', created_at: '2026-01-01T00:00:00.000Z' });
    const archived: Array<{ id: string; archivedAt: string | null }> = [];
    const audited: Array<Record<string, unknown>> = [];

    maybeAutoArchiveIdleGroups({
      now,
      listGroupsImpl: () => [group],
      lastUsageImpl: () => '2026-07-01T00:00:00.000Z',
      setArchivedImpl: (id, archivedAt) => archived.push({ id, archivedAt }),
      recordAuditImpl: (input) => {
        audited.push(input as unknown as Record<string, unknown>);
        return input as never;
      },
    });

    expect(archived).toEqual([{ id: 'g-idle', archivedAt: new Date(now).toISOString() }]);
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({
      actorKind: 'host',
      action: 'agent_group.auto_archive',
      targetKind: 'agent_group',
      targetId: 'g-idle',
      agentGroupId: 'g-idle',
      metadata: { reason: 'auto-idle' },
    });
  });

  it.each([
    {
      name: 'does not archive a group whose last usage_turns row is exactly 30 days old',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastUsageAgoMs: 30 * 24 * 60 * 60 * 1000,
      archived: false,
    },
    {
      name: 'archives a group one millisecond past the 30-day boundary',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastUsageAgoMs: 30 * 24 * 60 * 60 * 1000 + 1,
      archived: true,
    },
    {
      name: 'with no usage rows, archives a group created before the idle window',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastUsageAgoMs: null,
      archived: true,
    },
    {
      name: 'with no usage rows, does not archive a group created within the idle window',
      createdAt: '2026-07-25T00:00:00.000Z',
      lastUsageAgoMs: null,
      archived: false,
    },
  ])('$name', ({ createdAt, lastUsageAgoMs, archived }) => {
    const now = Date.parse('2026-08-03T00:00:00.000Z');
    const group = fakeGroup({ id: 'g-window', created_at: createdAt });
    const archivedIds: string[] = [];

    maybeAutoArchiveIdleGroups({
      now,
      listGroupsImpl: () => [group],
      lastUsageImpl: () => (lastUsageAgoMs === null ? null : new Date(now - lastUsageAgoMs).toISOString()),
      setArchivedImpl: (id) => archivedIds.push(id),
      recordAuditImpl: () => ({}) as never,
    });

    expect(archivedIds).toEqual(archived ? ['g-window'] : []);
  });

  it('never reconsiders a group that is already archived', () => {
    const now = Date.parse('2026-08-03T00:00:00.000Z');
    const group = fakeGroup({ id: 'g-already', archived_at: '2026-06-01T00:00:00.000Z' });
    const archived: string[] = [];
    const lastUsage = vi.fn(() => null);

    maybeAutoArchiveIdleGroups({
      now,
      listGroupsImpl: () => [group],
      lastUsageImpl: lastUsage,
      setArchivedImpl: (id) => archived.push(id),
      recordAuditImpl: () => ({}) as never,
    });

    expect(archived).toEqual([]);
    expect(lastUsage).not.toHaveBeenCalled();
  });

  describe('ledger blind spot (usage_turns has no row for this group ever)', () => {
    it('skips and logs rather than archiving when created_at cannot be parsed', () => {
      const now = Date.parse('2026-08-03T00:00:00.000Z');
      const group = fakeGroup({ id: 'g-unknown-created', created_at: '' });
      const archived: string[] = [];
      const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});

      maybeAutoArchiveIdleGroups({
        now,
        listGroupsImpl: () => [group],
        lastUsageImpl: () => null,
        setArchivedImpl: (id) => archived.push(id),
        recordAuditImpl: () => ({}) as never,
      });

      expect(archived).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('ledger blind spot'),
        expect.objectContaining({ agentGroupId: 'g-unknown-created' }),
      );
      warnSpy.mockRestore();
    });
  });

  it('runs once per day, then skips until the interval elapses', () => {
    const now = Date.now();
    let calls = 0;
    const group = fakeGroup({ id: 'g-throttle', created_at: '2026-01-01T00:00:00.000Z' });

    maybeAutoArchiveIdleGroups({
      now,
      listGroupsImpl: () => {
        calls++;
        return [group];
      },
      lastUsageImpl: () => null,
      setArchivedImpl: () => {},
      recordAuditImpl: () => ({}) as never,
    });
    maybeAutoArchiveIdleGroups({
      now: now + 60_000,
      listGroupsImpl: () => {
        calls++;
        return [group];
      },
      lastUsageImpl: () => null,
      setArchivedImpl: () => {},
      recordAuditImpl: () => ({}) as never,
    });
    expect(calls).toBe(1);

    maybeAutoArchiveIdleGroups({
      now: now + 24 * 60 * 60 * 1000 + 1,
      listGroupsImpl: () => {
        calls++;
        return [group];
      },
      lastUsageImpl: () => null,
      setArchivedImpl: () => {},
      recordAuditImpl: () => ({}) as never,
    });
    expect(calls).toBe(2);
  });
});

describe('rotateSkillUsageLog (skill-manage)', () => {
  it("trims a group's log to its own retention during the sweep", () => {
    createAgentGroup({
      id: 'ag-retention',
      name: 'Retention',
      folder: 'rotate-group',
      created_at: now(),
    });
    getDb().prepare('UPDATE agent_groups SET skill_usage_retention_days = 7 WHERE id = ?').run('ag-retention');

    const groupDir = path.join(TEST_GROUPS_DIR, 'rotate-group');
    fs.mkdirSync(groupDir, { recursive: true });
    const twentyDaysAgo = new Date(Date.now() - 20 * 86_400_000).toISOString();
    const today = new Date().toISOString();
    fs.writeFileSync(
      path.join(groupDir, '.skill-usage.jsonl'),
      [
        JSON.stringify({ ts: twentyDaysAgo, slug: 'past-retention', session_id: 's1' }),
        JSON.stringify({ ts: today, slug: 'recent', session_id: 's1' }),
      ].join('\n') + '\n',
    );

    rotateSkillUsageForGroup(getAgentGroup('ag-retention')!, TEST_GROUPS_DIR);

    const content = fs.readFileSync(path.join(groupDir, '.skill-usage.jsonl'), 'utf8');
    expect(content).not.toContain('past-retention');
    expect(content).toContain('recent');
  });

  it('drops entries older than retentionDays and keeps recent ones', () => {
    const groupDir = path.join(TEST_GROUPS_DIR, 'rotate-1');
    fs.mkdirSync(groupDir, { recursive: true });
    const jsonl = path.join(groupDir, '.skill-usage.jsonl');
    const now = new Date('2026-05-17T12:00:00.000Z');
    const oldTs = new Date(now.getTime() - 120 * 86_400_000).toISOString();
    const freshTs = new Date(now.getTime() - 5 * 86_400_000).toISOString();
    fs.writeFileSync(
      jsonl,
      [
        JSON.stringify({ ts: oldTs, slug: 'old-skill', session_id: 's1' }),
        JSON.stringify({ ts: freshTs, slug: 'fresh-skill', session_id: 's2' }),
      ].join('\n') + '\n',
    );

    const dropped = rotateSkillUsageLog(groupDir, 90, now);
    expect(dropped).toBe(1);

    const after = fs
      .readFileSync(jsonl, 'utf8')
      .split('\n')
      .filter((l) => l.length > 0);
    expect(after).toHaveLength(1);
    expect(JSON.parse(after[0]).slug).toBe('fresh-skill');
  });

  it('keeps lines appended while the rotation rewrites the file', () => {
    const groupDir = path.join(TEST_GROUPS_DIR, 'rotate-concurrent');
    fs.mkdirSync(groupDir, { recursive: true });
    const jsonl = path.join(groupDir, '.skill-usage.jsonl');
    const now = new Date('2026-05-17T12:00:00.000Z');
    const oldTs = new Date(now.getTime() - 120 * 86_400_000).toISOString();
    const freshTs = new Date(now.getTime() - 5 * 86_400_000).toISOString();
    fs.writeFileSync(
      jsonl,
      [
        JSON.stringify({ ts: oldTs, slug: 'old-skill', session_id: 's1' }),
        JSON.stringify({ ts: freshTs, slug: 'fresh-skill', session_id: 's2' }),
      ].join('\n') + '\n',
    );
    const realRename = fs.renameSync;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      fs.appendFileSync(
        jsonl,
        JSON.stringify({ ts: now.toISOString(), slug: 'during-rotation', session_id: 's3' }) + '\n',
      );
      realRename(from, to);
    });
    try {
      expect(rotateSkillUsageLog(groupDir, 90, now)).toBe(1);
    } finally {
      rename.mockRestore();
    }

    const slugs = fs
      .readFileSync(jsonl, 'utf8')
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l).slug);
    expect(slugs).toEqual(['fresh-skill', 'during-rotation']);
  });

  it('does not rewrite file when no entries would be dropped (mtime preserved)', () => {
    const groupDir = path.join(TEST_GROUPS_DIR, 'rotate-2');
    fs.mkdirSync(groupDir, { recursive: true });
    const jsonl = path.join(groupDir, '.skill-usage.jsonl');
    const now = new Date('2026-05-17T12:00:00.000Z');
    const freshTs = new Date(now.getTime() - 5 * 86_400_000).toISOString();
    fs.writeFileSync(jsonl, JSON.stringify({ ts: freshTs, slug: 'fresh', session_id: 's1' }) + '\n');

    const tenMinAgo = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(jsonl, tenMinAgo, tenMinAgo);
    const mtimeBefore = fs.statSync(jsonl).mtimeMs;

    const dropped = rotateSkillUsageLog(groupDir, 90, now);
    expect(dropped).toBe(0);

    const mtimeAfter = fs.statSync(jsonl).mtimeMs;
    expect(mtimeAfter).toBe(mtimeBefore);
  });

  it('returns 0 silently when the jsonl file does not exist', () => {
    const groupDir = path.join(TEST_GROUPS_DIR, 'rotate-missing');
    fs.mkdirSync(groupDir, { recursive: true });
    const dropped = rotateSkillUsageLog(groupDir, 90, new Date());
    expect(dropped).toBe(0);
  });

  it('keeps malformed lines rather than dropping data', () => {
    const groupDir = path.join(TEST_GROUPS_DIR, 'rotate-malformed');
    fs.mkdirSync(groupDir, { recursive: true });
    const jsonl = path.join(groupDir, '.skill-usage.jsonl');
    const now = new Date('2026-05-17T12:00:00.000Z');
    const oldTs = new Date(now.getTime() - 120 * 86_400_000).toISOString();
    fs.writeFileSync(
      jsonl,
      ['{not json', JSON.stringify({ ts: oldTs, slug: 'old', session_id: 's' })].join('\n') + '\n',
    );

    const dropped = rotateSkillUsageLog(groupDir, 90, now);
    expect(dropped).toBe(1);

    const after = fs
      .readFileSync(jsonl, 'utf8')
      .split('\n')
      .filter((l) => l.length > 0);
    expect(after).toEqual(['{not json']);
  });
});

function makeSessionDbs(): { inDb: Database.Database; outDb: Database.Database } {
  const inDb = new Database(':memory:');
  inDb.exec(`
    CREATE TABLE messages_in (
      id            TEXT PRIMARY KEY,
      seq           INTEGER UNIQUE,
      kind          TEXT NOT NULL,
      timestamp     TEXT NOT NULL,
      status        TEXT DEFAULT 'pending',
      process_after TEXT,
      recurrence    TEXT,
      series_id     TEXT,
      tries         INTEGER DEFAULT 0,
      trigger       INTEGER NOT NULL DEFAULT 1,
      platform_id   TEXT,
      channel_type  TEXT,
      thread_id     TEXT,
      content       TEXT NOT NULL
    );
  `);
  const outDb = new Database(':memory:');
  outDb.exec(`
    CREATE TABLE processing_ack (
      message_id     TEXT PRIMARY KEY,
      status         TEXT NOT NULL,
      status_changed TEXT NOT NULL
    );
  `);
  return { inDb, outDb };
}

function fakeSession(): Session {
  return {
    id: 'sess-test',
    agent_group_id: 'ag-test',
    messaging_group_id: null,
    thread_id: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: new Date().toISOString(),
  };
}

describe('deleteOrphanProcessingClaims', () => {
  it('removes only processing rows, leaves completed/failed alone', () => {
    const { outDb } = makeSessionDbs();
    const ts = new Date().toISOString();
    outDb.prepare("INSERT INTO processing_ack VALUES ('m-proc', 'processing', ?)").run(ts);
    outDb.prepare("INSERT INTO processing_ack VALUES ('m-done', 'completed', ?)").run(ts);
    outDb.prepare("INSERT INTO processing_ack VALUES ('m-fail', 'failed', ?)").run(ts);

    const removed = deleteOrphanProcessingClaims(outDb);

    expect(removed).toBe(1);
    const remaining = outDb.prepare('SELECT message_id, status FROM processing_ack ORDER BY message_id').all();
    expect(remaining).toEqual([
      { message_id: 'm-done', status: 'completed' },
      { message_id: 'm-fail', status: 'failed' },
    ]);
  });

  it('returns 0 when nothing to clear', () => {
    const { outDb } = makeSessionDbs();
    expect(deleteOrphanProcessingClaims(outDb)).toBe(0);
  });
});

describe('resetStuckProcessingRows — orphan claim cleanup', () => {
  it('deletes orphan processing_ack rows so next sweep tick does not see them', () => {
    const { inDb, outDb } = makeSessionDbs();
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

    inDb
      .prepare(
        "INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES ('m-1', 1, 'chat', ?, 'pending', '{}')",
      )
      .run(claimedAt);
    outDb.prepare("INSERT INTO processing_ack VALUES ('m-1', 'processing', ?)").run(claimedAt);

    expect(getProcessingClaims(outDb)).toHaveLength(1);

    resetStuckProcessingRows(inDb, outDb, fakeSession(), 'absolute-ceiling', outDb);

    expect(getProcessingClaims(outDb)).toEqual([]);

    const row = inDb.prepare('SELECT status, tries, process_after FROM messages_in WHERE id = ?').get('m-1') as {
      status: string;
      tries: number;
      process_after: string | null;
    };
    expect(row.status).toBe('pending');
    expect(row.tries).toBe(1);
    expect(row.process_after).not.toBeNull();
  });

  it('still clears orphan claims even when the inbound message has already been retried (skip path)', () => {
    const { inDb, outDb } = makeSessionDbs();
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();

    inDb
      .prepare(
        "INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, tries, content) VALUES ('m-2', 2, 'chat', ?, 'pending', ?, 1, '{}')",
      )
      .run(claimedAt, future);
    outDb.prepare("INSERT INTO processing_ack VALUES ('m-2', 'processing', ?)").run(claimedAt);

    resetStuckProcessingRows(inDb, outDb, fakeSession(), 'claim-stuck', outDb);

    expect(getProcessingClaims(outDb)).toEqual([]);
    const row = inDb.prepare('SELECT tries FROM messages_in WHERE id = ?').get('m-2') as { tries: number };
    expect(row.tries).toBe(1);
  });
});

describe('parseSqliteUtc', () => {
  const utcMs = Date.parse('2026-04-20T12:00:00.000Z');

  it.each([
    ['2026-04-20 12:00:00', 'no zone, space separator'],
    ['2026-04-20T12:00:00', 'no zone'],
    ['2026-04-20T12:00:00.000', 'no zone, milliseconds'],
    ['2026-04-20T12:00:00.000Z', 'Z marker'],
    ['2026-04-20T12:00:00z', 'lowercase z marker'],
    ['2026-04-20T14:00:00+02:00', 'positive offset'],
    ['2026-04-20T14:00:00+0200', 'offset without colon'],
    ['2026-04-20T07:00:00-05:00', 'negative offset'],
  ])('reads %s (%s) as 12:00 UTC', (input) => {
    expect(parseSqliteUtc(input)).toBe(utcMs);
  });

  it('returns NaN for unparseable input', () => {
    expect(Number.isNaN(parseSqliteUtc('not a date'))).toBe(true);
  });
});

describe('email fetch coverage', () => {
  const hour = 60 * 60 * 1000;
  const first = Date.parse('2026-06-12T12:00:00Z');
  const outage = first - 96 * hour;
  const statePath = () => path.join(TEST_DATA_DIR, 'email-digest-state.json');

  beforeEach(() => {
    _testOnly_resetEmailTasksTick();
    _resetAccountCooldownsForTest();
  });

  it('starts one day back with no history or a future-skewed timestamp', () => {
    const floor = first - 24 * hour;
    expect(getEmailFetchStarts(['mail'], floor).get('mail')?.getTime()).toBe(floor);
    fs.writeFileSync(statePath(), JSON.stringify({ lastSuccessfulFetchAtMs: first + hour }));
    expect(getEmailFetchStarts(['mail'], floor).get('mail')?.getTime()).toBe(floor);
  });

  it.each(['failed', 'rate-limited'] as const)(
    'recovers older mail after a %s account without rewinding a healthy mailbox',
    async (failure) => {
      fs.writeFileSync(
        statePath(),
        JSON.stringify(
          failure === 'failed'
            ? { lastSuccessfulFetchAtMs: outage }
            : { lastSuccessfulFetchAtMs: first - hour, emailFetchBackfillFromMs: outage },
        ),
      );
      const db = openFeedDb(path.join(TEST_DATA_DIR, 'email-coverage.db'));
      const now = vi.spyOn(Date, 'now');
      const accounts = ['delayed', 'healthy'].map((id) => ({
        id,
        type: 'gmail' as const,
        label: id,
        credentialsDir: '/unused',
      }));
      const oldMailTime = first - 48 * hour;
      const runner = vi.fn<EmailAccountRunner>(async (account, since) => {
        if (account.id === 'healthy') return [];
        if (Date.now() < first + 48 * hour) {
          if (failure === 'rate-limited') throw new EmailFetchRateLimitedError([], 48 * hour, new Error('quota'));
          throw new Error('mailbox unavailable');
        }
        if (oldMailTime < since.getTime()) return [];
        return [
          {
            account: account.id,
            account_label: account.label,
            message_id: 'delayed-letter',
            from_email: 'sender@example.test',
            subject: 'Older message',
            body: 'Hello',
            received_at: new Date(oldMailTime).toISOString(),
            fetched_at: new Date(Date.now()).toISOString(),
          },
        ];
      });
      const startsFor = (account: string) =>
        runner.mock.calls.filter(([a]) => a.id === account).map(([, since]) => since.getTime());

      try {
        for (const elapsed of [0, 0.5, 24, 48, 48.5]) {
          const at = first + elapsed * hour;
          now.mockReturnValue(at);
          runEmailMaintenance({
            now: new Date(at),
            timezone: 'UTC',
            getDb: () => db,
            loadConfig: () => ({ accounts, urgent: { urgent_senders: [], urgent_keywords: [] }, delivery: null }),
            runFetchTask: (database, opts) =>
              runEmailFetchTask(database, {
                ...opts,
                recordEvent: vi.fn(),
                fetchEmails: (configured, since, context) =>
                  fetchConfiguredEmails(configured, since, { ...context, runner }),
              }),
          });
          await takePendingEmailWork()!();
        }
        expect(selectPendingEmails(db, { limit: 5 }).map((row) => row.message_id)).toEqual(['delayed-letter']);
        expect(startsFor('healthy')).toEqual([
          outage,
          first - 23.5 * hour,
          first,
          first + 24 * hour,
          first + 24.5 * hour,
        ]);
        expect(startsFor('delayed')).toEqual(
          failure === 'failed'
            ? [outage, outage, outage, outage, first + 24.5 * hour]
            : [outage, outage, first + 24.5 * hour],
        );
      } finally {
        now.mockRestore();
        closeFeedDb(db);
      }
    },
  );
});

describe('runWithWatchdog', () => {
  it('resolves when the body settles before the deadline', async () => {
    const body = vi.fn().mockResolvedValue(undefined);
    await expect(runWithWatchdog(body, 1000, 'test')).resolves.toBeUndefined();
    expect(body).toHaveBeenCalledOnce();
  });

  it('rejects when the body hangs past the deadline (so the caller can release the lane)', async () => {
    const hang = () => new Promise<void>(() => {});
    await expect(runWithWatchdog(hang, 10, 'email task')).rejects.toThrow(/watchdog fired/);
  });

  it('propagates the body error unchanged', async () => {
    const err = new Error('boom');
    await expect(runWithWatchdog(() => Promise.reject(err), 1000, 'test')).rejects.toBe(err);
  });

  it('keeps waiting for the real IO after the watchdog releases the lane', async () => {
    vi.useFakeTimers();
    _testOnly_beginSweepLifecycleTracking();
    let releaseBody!: () => void;
    const body = () =>
      new Promise<void>((resolve) => {
        releaseBody = resolve;
      });

    const raced = runWithWatchdog(body, 10, 'email task');
    const watchdogFailure = expect(raced).rejects.toThrow(/watchdog fired/);
    await vi.advanceTimersByTimeAsync(10);
    await watchdogFailure;

    const stopping = stopHostSweep();
    let stopped = false;
    void stopping.then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);

    releaseBody();
    await stopping;
    expect(stopped).toBe(true);
    vi.useRealTimers();
  });
});

describe('eventLoopStallDetail', () => {
  it('stays silent for a small delay', () => {
    expect(eventLoopStallDetail(299, ['fetch'])).toBeNull();
  });

  it('reports a stall with the work active around it', () => {
    expect(eventLoopStallDetail(300, ['fetch', 'runtime-now'])).toEqual({
      kind: 'host.event-loop-stall',
      lagMs: 300,
      active: ['fetch', 'runtime-now'],
    });
  });
});

describe('SweepActivity', () => {
  it('names work that held the loop and finished before the probe could run', () => {
    const activity = new SweepActivity();
    activity.begin('job');
    activity.end('job');
    expect(activity.drain()).toEqual(['job']);
    expect(activity.drain()).toEqual([]);
  });

  it('names work in flight at the last probe that finished during the stall', () => {
    const activity = new SweepActivity();
    activity.begin('fetch');
    expect(activity.drain()).toEqual(['fetch']);
    activity.end('fetch');
    expect(activity.drain()).toEqual(['fetch']);
    expect(activity.drain()).toEqual([]);
  });

  it('is empty only when the sweep was idle since the probe before', () => {
    expect(new SweepActivity().drain()).toEqual([]);
  });
});

describe('slowSweepDetail', () => {
  const steps = [
    { step: 'a', ms: 10 },
    { step: 'b', ms: 300 },
    { step: 'c', ms: 40 },
    { step: 'd', ms: 90 },
    { step: 'e', ms: 20 },
    { step: 'f', ms: 60 },
  ];

  it('stays silent for a tick under the threshold', () => {
    expect(slowSweepDetail(499, steps)).toBeNull();
  });

  it('names the slowest steps of a slow tick, slowest first', () => {
    expect(slowSweepDetail(500, steps)).toEqual({
      kind: 'host.sweep-slow',
      totalMs: 500,
      slowest: [
        { step: 'b', ms: 300 },
        { step: 'd', ms: 90 },
        { step: 'f', ms: 60 },
        { step: 'c', ms: 40 },
        { step: 'e', ms: 20 },
      ],
    });
  });
});

describe('tickFeedMaintenance', () => {
  beforeEach(() => {
    _testOnly_resetFeedMaintenanceTick();
  });

  function makeDeps(overrides: Partial<Parameters<typeof tickFeedMaintenance>[0]> = {}) {
    return {
      now: new Date('2026-06-12T05:00:00.000Z'),
      getDb: () => ({}) as Database.Database,
      expirySweep: vi.fn().mockReturnValue({ disabledSourceExpired: 0, ageExpired: 0 }),
      countEligible: vi.fn().mockReturnValue(0),
      reenqueueScore: vi.fn(),
      warnBriefingGap: vi.fn().mockReturnValue(false),
      ...overrides,
    };
  }

  it('runs the expiry sweep, eligible count, and briefing guard on the first tick', () => {
    const deps = makeDeps();
    const result = tickFeedMaintenance(deps);
    expect(result.ran).toBe(true);
    expect(deps.expirySweep).toHaveBeenCalledOnce();
    expect(deps.countEligible).toHaveBeenCalledOnce();
    expect(deps.warnBriefingGap).toHaveBeenCalledOnce();
    expect(deps.reenqueueScore).not.toHaveBeenCalled();
  });

  it('throttles to the configured interval (a second immediate tick is a no-op)', () => {
    const deps = makeDeps();
    tickFeedMaintenance(deps);
    const second = tickFeedMaintenance({ ...deps, now: new Date('2026-06-12T05:10:00.000Z') });
    expect(second.ran).toBe(false);
    expect(deps.expirySweep).toHaveBeenCalledOnce();
  });

  it.each([
    [199, false],
    [200, true],
    [500, true],
  ])('with %i scorer-eligible pending rows, re-enqueues an hourly_score nudge: %s', (eligible, reenqueued) => {
    const deps = makeDeps({ countEligible: vi.fn().mockReturnValue(eligible) });
    const result = tickFeedMaintenance(deps);
    expect(deps.countEligible).toHaveBeenCalledOnce();
    expect(result.eligiblePending).toBe(eligible);
    expect(result.reenqueuedScore).toBe(reenqueued);
    expect(deps.reenqueueScore).toHaveBeenCalledTimes(reenqueued ? 1 : 0);
  });

  it('surfaces expiry counts in the result', () => {
    const deps = makeDeps({
      expirySweep: vi.fn().mockReturnValue({ disabledSourceExpired: 7, ageExpired: 9 }),
    });
    const result = tickFeedMaintenance(deps);
    expect(result.disabledSourceExpired).toBe(7);
    expect(result.ageExpired).toBe(9);
  });
});

describe('warnDailyAssembleBriefingGap', () => {
  function feedBriefingsDb(opts: { enabledSource?: boolean } = {}): Database.Database {
    const db = new Database(':memory:');
    db.exec(
      `CREATE TABLE feed_briefings (id INTEGER PRIMARY KEY AUTOINCREMENT, briefing_date TEXT NOT NULL UNIQUE, content_md TEXT);
       CREATE TABLE feed_sources (id INTEGER PRIMARY KEY AUTOINCREMENT, enabled INTEGER NOT NULL DEFAULT 1)`,
    );
    if (opts.enabledSource !== false) db.prepare('INSERT INTO feed_sources (enabled) VALUES (1)').run();
    return db;
  }

  function localParts(now: Date): { date: string; hour: number } {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(now)
        .map((p) => [p.type, p.value]),
    );
    return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
  }

  function afterAssembleWindow(): Date {
    for (let h = 0; h < 48; h++) {
      const candidate = new Date(Date.UTC(2026, 5, 12, h, 30, 0));
      if (localParts(candidate).hour >= 22) return candidate;
    }
    throw new Error('no local hour >= 22 found');
  }

  function beforeAssembleWindow(): Date {
    for (let h = 0; h < 48; h++) {
      const candidate = new Date(Date.UTC(2026, 5, 12, h, 30, 0));
      if (localParts(candidate).hour < 22) return candidate;
    }
    throw new Error('no local hour < 22 found');
  }

  it('warns when the assemble window has passed and no feed_briefings row exists', () => {
    const db = feedBriefingsDb();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      const now = afterAssembleWindow();
      expect(warnDailyAssembleBriefingGap(db, now)).toBe(true);
      expect(warn).toHaveBeenCalledWith(
        'daily_assemble produced no feed_briefings row for the elapsed window',
        expect.objectContaining({ briefingDate: localParts(now).date }),
      );
    } finally {
      warn.mockRestore();
      db.close();
    }
  });

  it('does not warn when a briefing row exists for the local date', () => {
    const db = feedBriefingsDb();
    const now = afterAssembleWindow();
    db.prepare('INSERT INTO feed_briefings (briefing_date, content_md) VALUES (?, ?)').run(localParts(now).date, 'x');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      expect(warnDailyAssembleBriefingGap(db, now)).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      db.close();
    }
  });

  it('does not warn before the assemble window has elapsed', () => {
    const db = feedBriefingsDb();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      expect(warnDailyAssembleBriefingGap(db, beforeAssembleWindow())).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      db.close();
    }
  });

  it('does not warn when the feed subsystem has no enabled sources (fresh install)', () => {
    const db = feedBriefingsDb({ enabledSource: false });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      expect(warnDailyAssembleBriefingGap(db, afterAssembleWindow())).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      db.close();
    }
  });
});

describe('email digest window dedup survives a host restart', () => {
  beforeEach(() => {
    _testOnly_resetEmailTasksTick();
  });

  it('does not re-serve a window already served before the restart', async () => {
    const runFetchTask = vi.fn().mockResolvedValue({ inserted: 0, urgent: 0 });
    const runDigest = vi.fn().mockResolvedValue({ queued: 1, taskId: 'email-digest-1' });
    const loadConfig = () => ({
      accounts: [{ id: 'gmail', type: 'gmail' as const, label: 'Gmail', credentialsDir: '/tmp/gmail' }],
      urgent: { urgent_senders: [], urgent_keywords: [] },
      delivery: { logical_channel: 'email-digest' },
    });
    const tickArgs = {
      now: new Date('2026-05-09T01:05:00.000Z'),
      timezone: EMAIL_LOCAL_TZ,
      getDb: () => ({}) as Database.Database,
      loadConfig,
      runFetchTask,
      runDigest,
      isDeliveryBound: () => true,
      digestJitterMinute: () => 0,
    };

    expect(tickEmailTasks(tickArgs)).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(runDigest).toHaveBeenCalledTimes(1);

    _testOnly_resetEmailTasksTickInMemoryOnly();

    tickEmailTasks(tickArgs);
    await new Promise((resolve) => setImmediate(resolve));
    expect(runDigest).toHaveBeenCalledTimes(1);
  });
});
