import { beforeEach, describe, expect, it, vi } from 'vitest';

const deliver = vi.fn();
vi.mock('../../core/delivery/delivery.js', () => ({ getDeliveryAdapter: () => ({ deliver }) }));
vi.mock('../../shared/db/messaging-groups.js', () => ({
  getMessagingGroup: (id: string) =>
    id === 'mg-review' ? { id, channel_type: 'telegram', platform_id: 'telegram:-1001' } : undefined,
}));

import { handleRetiredNmemGovernanceDecision } from './decision.js';
import { dropRetiredNmemGovernanceAction, nmemGovernanceDeliveryActionContribution } from './delivery-actions.js';
import { nmemGovernanceApprovalContribution } from './index.js';
import { nmemAuditDeliveryActionContribution } from '../nmem-audit/delivery-actions.js';

const session = {
  id: 'sess-review',
  agent_group_id: 'talk_agent',
  messaging_group_id: 'mg-review',
  thread_id: 'telegram:-1001:42',
};

beforeEach(() => deliver.mockReset());

describe('retired nMem governance', () => {
  it('answers every option on an old approval card with a notice and never wakes the agent', async () => {
    const notify = vi.fn();
    for (const selectedOption of ['approve', 'revise', 'reject', 'evidence']) {
      const result = await handleRetiredNmemGovernanceDecision({
        session,
        payload: { caseId: 'case-1', locale: 'en' },
        selectedOption,
        userId: 'telegram:1',
        notify,
      });
      expect(result).toMatchObject({ wake: false, auditStatus: 'rejected' });
    }
    expect(notify).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledTimes(4);
    const [channelType, platformId, threadId, kind, body] = deliver.mock.calls[0];
    expect([channelType, platformId, threadId, kind]).toEqual([
      'telegram',
      'telegram:-1001',
      'telegram:-1001:42',
      'chat',
    ]);
    expect(JSON.parse(body).text).toContain('retired on 2026-10-23');
  });

  it('still settles the approval when the notice cannot be delivered', async () => {
    deliver.mockRejectedValueOnce(new Error('synthetic delivery outage'));
    const result = await handleRetiredNmemGovernanceDecision({
      session,
      payload: { caseId: 'case-1' },
      selectedOption: 'approve',
      userId: 'telegram:1',
      notify: vi.fn(),
    });
    expect(result).toMatchObject({ wake: false, auditStatus: 'rejected' });
  });

  it('keeps answering the same approval and delivery actions so old cards and containers do not fail', () => {
    expect(nmemGovernanceApprovalContribution.actions.map((action) => action.action)).toEqual([
      'nmem_governance_approval',
      'nmem_governance_revision_reason',
    ]);
    expect(nmemGovernanceDeliveryActionContribution.actions.map((action) => action.action)).toEqual([
      'nmem_governance_approval',
      'nmem_governance_publish',
    ]);
    expect(nmemAuditDeliveryActionContribution.actions.map((action) => action.action)).toEqual(['nmem_audit_report']);
  });

  it('drops an old container action without throwing, so delivery does not retry it', async () => {
    await expect(
      dropRetiredNmemGovernanceAction({ action: 'nmem_governance_publish' }, session, { messageId: 'm1' }),
    ).resolves.toBeUndefined();
    const [{ handler }] = nmemAuditDeliveryActionContribution.actions;
    await expect(handler({ action: 'nmem_audit_report' }, session, { messageId: 'm2' })).resolves.toBeUndefined();
  });
});
