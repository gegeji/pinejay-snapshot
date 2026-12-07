import fs from 'node:fs';
import path from 'node:path';
import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { getLogicalChannel, getPrimaryLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';
import { isGlobalAdmin, isOwner } from '../../core/permissions/db/user-roles.js';
import { hostAccessToken } from './authority-https.js';
import { createDevelopmentBoardRoute } from './board-route.js';
import { onWorkItemsChanged, openWorkStore, workStorePath } from './store.js';
import { ConditionReminders, FileChanges, SweepInterval, WORK_CONDITION_PREFIX } from './condition-reminders.js';
import { awaitingIntegration, closeDeployed, newRefusals } from './integration-sweep.js';
import { CHECK_IN_INTERVAL_MS, localMachineName } from './desks.js';
import { WeeklyDigest } from './weekly-digest.js';
import { INSPECTION_AGENT_GROUP } from '../../shared/contracts/issue-inspection.js';
import { TelegramApprovals, WORK_APPROVAL_PREFIX, type ApprovalTarget } from './telegram-approvals.js';

const STORE_SWEEP_INTERVAL_MS = 5 * 60_000;
const SWEEP_SLACK_MS = 30_000;

export const developmentApprovalExtension = defineHostExtension({
  id: 'development-approvals',
  capabilities: ['sessions', 'messages', 'board', 'agent'],
  setup(api) {
    const accessToken = () => hostAccessToken(api);
    api.registerBoardRoute(
      createDevelopmentBoardRoute({
        accessToken,
        build: {
          key: () => api.install.runningBuildKey(),
          contains: (revision) => api.install.runningBuildContainsAsync(revision),
        },
      }),
    );
    const openStore = () =>
      fs.existsSync(workStorePath()) ? openWorkStore(process.cwd(), { accessToken: accessToken() }) : null;
    const stateFile = (name: string) => () => path.join(path.dirname(workStorePath()), name);
    const target = (): ApprovalTarget | null => {
      const logical = getLogicalChannel('admin');
      const binding = getPrimaryLogicalChannelBinding('admin');
      if (!logical || binding?.channel_type !== 'telegram') return null;
      const group = getMessagingGroupByPlatform(binding.channel_type, binding.platform_id);
      if (!group) return null;
      const { sessionId } = api.sessions.resolve(logical.agent_group_id, {
        kind: 'logical-channel',
        logicalChannelId: logical.id,
        messagingGroupId: group.id,
        threadId: binding.thread_id,
      });
      return {
        agentGroupId: logical.agent_group_id,
        sessionId,
        platformId: binding.platform_id,
        channelType: binding.channel_type,
        threadId: binding.thread_id,
      };
    };
    const approvals = new TelegramApprovals({
      capabilities: api,
      openStore,
      stateFile: stateFile('development-approval-notices.json'),
      isAdmin: (userId) => isOwner(userId) || isGlobalAdmin(userId),
      approvalsUrl() {
        const origin = api.install.runtimeBoard.publicOrigin.trim().replace(/\/+$/, '');
        return origin ? `${origin}/runtime/development/approvals` : null;
      },
      target,
    });
    const reminders = new ConditionReminders({
      capabilities: api,
      openStore,
      stateFile: stateFile('development-condition-reminders.json'),
      target,
      isAdmin: (userId) => isOwner(userId) || isGlobalAdmin(userId),
      itemUrl(id) {
        const origin = api.install.runtimeBoard.publicOrigin.trim().replace(/\/+$/, '');
        return origin ? `${origin}/runtime/development/${encodeURIComponent(id)}` : null;
      },
      deployed: (item) => api.install.runningBuildContains(item.integratedRevision ?? item.verificationRevision ?? ''),
    });
    const digest = new WeeklyDigest({
      capabilities: api,
      openStore,
      stateFile: stateFile('development-weekly-digest.json'),
      target,
      isAdmin: (userId) => isOwner(userId) || isGlobalAdmin(userId),
      itemsUrl() {
        const origin = api.install.runtimeBoard.publicOrigin.trim().replace(/\/+$/, '');
        return origin ? `${origin}/runtime/development` : null;
      },
      deployed: (item) => api.install.runningBuildContains(item.integratedRevision ?? item.verificationRevision ?? ''),
      timezone: () => api.install.timezone,
      rehearsal: () => api.install.rehearsal(),
    });
    api.registerContainerService({
      name: 'weekly-digest',
      pathPrefix: '/weekly-digest',
      agentGroupIds: [INSPECTION_AGENT_GROUP],
      urlEnv: 'PINEJAY_DIGEST_URL',
      bearerEnv: 'PINEJAY_DIGEST_BEARER',
      createHandler: ({ resolveBearerIdentity }) => digest.handler(resolveBearerIdentity),
    });
    api.registerChannelCallback({ prefix: WORK_APPROVAL_PREFIX, handle: (ctx) => approvals.callback(ctx) });
    api.registerChannelCallback({ prefix: WORK_CONDITION_PREFIX, handle: (ctx) => reminders.callback(ctx) });
    api.addRouterExtensions({
      componentId: 'development-approvals',
      interceptors: [
        { name: 'condition-feedback', intercept: (ctx) => reminders.interceptReply(ctx) },
        { name: 'weekly-digest-pick', intercept: (ctx) => digest.interceptReply(ctx) },
      ],
    });
    api.registerCommand({
      name: '/approval_reason',
      adminOnly: true,
      scope: 'messaging-group',
      handle: (ctx) => approvals.reasonCommand(ctx),
    });
    api.registerService({
      name: 'development approval updates',
      phase: 'background',
      failure: 'degrade',
      enabled: ({ rehearsal }) => !rehearsal,
      start() {
        approvals.sync();
        return onWorkItemsChanged((file) => {
          if (file === workStorePath()) approvals.sync();
        });
      },
      stop: (unsubscribe) => unsubscribe(),
    });
    const storeFiles = new FileChanges(() => [workStorePath(), `${workStorePath()}-wal`]);
    const approvalsSweep = new SweepInterval(STORE_SWEEP_INTERVAL_MS);
    const remindersSweep = new SweepInterval(STORE_SWEEP_INTERVAL_MS);
    api.registerSweepJob({
      name: 'development-approvals',
      failureLabel: 'Development approval synchronization failed',
      run: ({ now, rehearsal }) => {
        if (rehearsal) return;
        const changed = storeFiles.changed();
        if (changed || approvals.hasOpenNotices() || approvalsSweep.due(now)) approvals.sync();
      },
    });
    api.registerSweepJob({
      name: 'development-execution-expiry',
      failureLabel: 'Development execution expiry failed',
      run: ({ rehearsal }) => {
        if (rehearsal) return;
        const store = openStore();
        if (!store) return;
        try {
          store.recoverExpired();
        } catch (error) {
          if (isStoreBusy(error)) return;
          throw error;
        } finally {
          store.close();
        }
      },
    });
    const reportedRefusals = new Map<string, string>();
    api.registerSweepJob({
      name: 'development-integration',
      failureLabel: 'Development integration closing failed',
      run: async ({ rehearsal }) => {
        if (rehearsal) return;
        const store = openStore();
        if (!store) return;
        let refused: Array<{ id: string; reason: string }>;
        try {
          const revisions = awaitingIntegration(store).flatMap(
            (item) => item.verificationRevision ?? item.revision ?? [],
          );
          const matches = await api.install.runningBuildMatches(revisions);
          refused = [...matches.values()].some(Boolean)
            ? closeDeployed(store, {
                contains: (revision) => matches.get(revision) === true,
                landing: (revision) => {
                  const match = matches.get(revision);
                  return match && match !== true ? match : null;
                },
                proposalExists: (file) => fs.existsSync(path.join(process.cwd(), file)),
              }).refused
            : [];
        } catch (error) {
          if (isStoreBusy(error)) return;
          throw error;
        } finally {
          store.close();
        }
        const fresh = newRefusals(refused, reportedRefusals);
        if (fresh.length)
          throw new Error(
            `Items not closed though the running build holds their commit: ${fresh.map((entry) => `${entry.id}: ${entry.reason}`).join('; ')}`,
          );
      },
    });
    let checkedInAt = 0;
    api.registerSweepJob({
      name: 'development-desk-checkin',
      failureLabel: 'Development desk check-in failed',
      run: ({ rehearsal }) => {
        if (rehearsal || Date.now() - checkedInAt < CHECK_IN_INTERVAL_MS - SWEEP_SLACK_MS) return;
        const store = openStore();
        if (!store) return;
        try {
          store.checkIn({ machine: localMachineName() });
          checkedInAt = Date.now();
        } catch (error) {
          if (isStoreBusy(error)) return;
          throw error;
        } finally {
          store.close();
        }
      },
    });
    api.registerSweepJob({
      name: 'development-condition-reminders',
      failureLabel: 'Development condition reminders failed',
      run: ({ now, rehearsal }) => {
        if (!rehearsal && remindersSweep.due(now)) reminders.sync();
      },
    });
    api.registerSweepJob({
      name: 'development-weekly-digest',
      failureLabel: 'Development weekly digest failed',
      run: ({ rehearsal }) => {
        if (!rehearsal) digest.sync();
      },
    });
  },
});

function isStoreBusy(error: unknown): boolean {
  return (error as { code?: unknown })?.code === 'SQLITE_BUSY';
}
