import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup } from '../../shared/db/index.js';
import { composeHostExtensions } from '../../core/extension-runtime/compose.js';
import { retiredCuratorCommand, retiredReviewCommand, retrospectiveHostExtension } from './extension.js';
import { acceptSuggestion, createSuggestion, getSuggestion } from './suggestions.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

vi.mock('../../shared/capabilities.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/capabilities.js')>()),
  isCapabilityAvailable: () => false,
}));

const GROUP = 'g-ext';
const HOST = { kind: 'host', id: 'retrospective' } as const;

beforeEach(() => {
  initMigratedTestDb();
  createAgentGroup({ id: GROUP, name: 'E', folder: GROUP, created_at: '2026-06-01T00:00:00Z' });
});

afterEach(() => {
  closeDb();
});

function compose() {
  return composeHostExtensions([retrospectiveHostExtension], { recordEvent: () => 'e' });
}

describe('retrospective extension', () => {
  it('registers report intake, commands, leftover buttons, the board API, upkeep and the retired approval, but no dispatch or digest', () => {
    const runtime = compose();
    expect(runtime.sweepPhases.flatMap((entry) => entry.phases.map((phase) => phase.id))).toEqual([]);
    expect(runtime.outboundKinds.map((entry) => entry.handler.kind)).toEqual([
      'review-report',
      'review-verification-report',
    ]);
    expect(runtime.commands.map((entry) => entry.command.name)).toEqual(['/review', '/curator']);
    expect(runtime.instructionFragments.map((entry) => entry.contribution.name)).toEqual(['retrospective-learned']);
    expect(runtime.sweepJobs.map((entry) => entry.job.name)).toEqual([
      'retrospective-suggestion-expiry',
      'retrospective-upkeep',
    ]);
    expect(runtime.channelCallbacks.map((entry) => entry.callback.prefix)).toEqual(['rv:']);
    expect(runtime.boardRoutes.map((entry) => entry.route.pathPrefix)).toEqual(['/api/retrospective/suggestions']);
    expect(runtime.approvalActions.flatMap((entry) => entry.actions.map((action) => action.action))).toEqual([
      'review_write_approval',
    ]);
    expect(runtime.deliveryActions.flatMap((entry) => entry.actions.map((action) => action.action))).toEqual([
      'review_write_approval',
    ]);
  });

  it('answers /review with the retirement notice instead of dispatching', () => {
    const replies: Array<[string, string]> = [];
    retiredReviewCommand.handle({ reply: (text: string, id: string) => replies.push([text, id]) } as never);
    expect(replies).toEqual([['会话复盘已下线。跨会话的回顾由 Hermes 推送到 soul 频道。', 'review-retired']]);
  });

  it('answers /curator with the removal notice', () => {
    const replies: Array<[string, string]> = [];
    retiredCuratorCommand.handle({ reply: (text: string, id: string) => replies.push([text, id]) } as never);
    expect(replies).toEqual([['Skill 整理器已删除，不再检查或归档 Skill。', 'curator-retired']]);
  });

  it('answers a leftover write-approval card without applying anything', async () => {
    const [{ actions }] = compose().approvalActions;
    const notify = vi.fn();
    const result = await actions[0].handle({
      session: { id: 's', agent_group_id: GROUP } as never,
      payload: { target: 'CLAUDE.local.md' },
      selectedOption: 'approve',
      userId: 'u',
      notify,
    });
    expect(notify).toHaveBeenCalledWith('复盘写入审批已退役，这次决定没有写入任何内容。');
    expect(result).toMatchObject({ wake: false, auditStatus: 'rejected' });
  });

  it('renders nothing for a group without active entries', () => {
    const [{ contribution }] = compose().instructionFragments;
    const group = { id: GROUP } as Parameters<typeof contribution.render>[0];
    expect(contribution.render(group)).toBeNull();
    const { suggestion } = createSuggestion({
      agentGroupId: GROUP,
      runId: null,
      category: 'fact',
      body: 'x',
      actor: HOST,
    });
    expect(contribution.render(group)).toBeNull();
    acceptSuggestion({ id: suggestion.id, expectedVersion: 1, actor: { kind: 'user', id: 'u' } });
    expect(contribution.render(group)).toContain('- x (from ');
  });

  it('expires unanswered suggestions while the retrospective capability is off', async () => {
    const created = new Date('2026-09-01T00:00:00.000Z');
    const { suggestion } = createSuggestion({
      agentGroupId: GROUP,
      runId: null,
      category: 'fact',
      body: 'stale',
      actor: HOST,
      now: created,
    });
    const [{ job }] = compose().sweepJobs;
    await job.run({ now: new Date('2026-09-20T00:00:00.000Z') });
    expect(getSuggestion(suggestion.id)?.status).toBe('expired');
  });
});
