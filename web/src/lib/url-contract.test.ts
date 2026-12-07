import { describe, expect, it } from 'vitest';

import { groupConfigPath, groupPath, issuesPath, problemPath, problemsPath, sessionPath } from './links';
import { checkLink, declaredParamsFor, PAGE_QUERY_CONTRACTS, resolveContractKey } from './url-contract';
import { ISSUE_QUERY_PARAM, issueDeepLinkPath } from '../../../src/extensions/ops-alerts/issue-deep-link';

function expectCompliant(href: string): void {
  expect(checkLink(href)).toEqual({ unresolved: false, undeclared: [] });
}

describe('url-contract: resolution', () => {
  it('resolves a static page path to itself', () => {
    expect(resolveContractKey('/usage')).toBe('/usage');
  });

  it('resolves dynamic segments to their :id contract key', () => {
    expect(resolveContractKey('/sessions/sess_abc123')).toBe('/sessions/:id');
    expect(resolveContractKey('/groups/chronicle_auditor')).toBe('/groups/:id');
    expect(resolveContractKey('/groups/chronicle_auditor/config')).toBe('/groups/:id/config');
  });

  it('keeps retired and merged-away routes out of the page contract', () => {
    expect(resolveContractKey('/tasks')).toBeUndefined();
    expect(resolveContractKey('/group-config')).toBeUndefined();
    expect(resolveContractKey('/outcomes')).toBeUndefined();
    expect(resolveContractKey('/reviews')).toBeUndefined();
    expect(resolveContractKey('/m/chronicle/places')).toBeUndefined();
    expectCompliant('/sessions?session=sess_1');
  });

  it('follows PreserveQueryRedirect source paths to their new-home contract', () => {
    expect(resolveContractKey('/incidents')).toBe('/problems');
    expect(resolveContractKey('/issues')).toBe('/problems');
    expect(resolveContractKey('/sessions')).toBe('/sessions');
  });

  it('returns undefined for a pathname the contract does not know', () => {
    expect(resolveContractKey('/nope')).toBeUndefined();
    expect(declaredParamsFor('/nope')).toBeUndefined();
  });

  it('checkLink flags an undeclared param instead of passing silently', () => {
    expect(checkLink('/problems?bogus=1')).toEqual({ unresolved: false, undeclared: ['bogus'] });
  });

  it('checkLink flags an unresolved pathname', () => {
    expect(checkLink('/nope?x=1').unresolved).toBe(true);
  });

  it('checkLink resolves a redirect-source link against its target contract', () => {
    expectCompliant('/incidents?issue=some-key');
  });
});

describe('url-contract: links.ts builders stay inside their page contract', () => {
  it('groupPath / groupConfigPath', () => {
    expectCompliant(groupPath('chronicle_auditor'));
    expectCompliant(groupConfigPath('chronicle_auditor'));
    expect(groupConfigPath('a/b')).toBe('/groups/a%2Fb/config');
  });

  it('sessionPath — every tab and the issue-focus option, alone and combined', () => {
    expectCompliant(sessionPath('sess_1'));
    expectCompliant(sessionPath('sess_1', { tab: 'conversation' }));
    expectCompliant(sessionPath('sess_1', { tab: 'transcript' }));
    expectCompliant(sessionPath('sess_1', { tab: 'usage' }));
    expectCompliant(sessionPath('sess_1', { tab: 'activity' }));
    expectCompliant(sessionPath('sess_1', { issueKey: 'issue-v1-x' }));
    expectCompliant(sessionPath('sess_1', { tab: 'activity', issueKey: 'issue-v1-x' }));
  });

  it('issuesPath — every option alone and in the combinations real call sites use', () => {
    expectCompliant(issuesPath());
    expectCompliant(issuesPath({ issueKey: 'issue-v1-x' }));
    expectCompliant(issuesPath({ eventId: 'evt_1' }));
    expectCompliant(issuesPath({ eventId: 'evt_1', fromEventId: 'evt_0' }));
    expectCompliant(issuesPath({ eventId: 'evt_1', fromEventId: 'issue' }));
    expectCompliant(issuesPath({ filterTaskId: 'task_1' }));
    expectCompliant(issuesPath({ filterSessionId: 'sess_1' }));
    expectCompliant(issuesPath({ filterAgentGroupId: 'group_1' }));
    expectCompliant(issuesPath({ issueKey: 'issue-v1-x', filterSessionId: 'sess_1' }));
    expectCompliant(issuesPath({ issueKey: 'issue-v1-x', filterAgentGroupId: 'group_1' }));
    expectCompliant(issuesPath({ history: true }));
    expectCompliant(
      issuesPath({
        issueKey: 'issue-v1-x',
        eventId: 'evt_1',
        fromEventId: 'evt_0',
        filterTaskId: 'task_1',
        filterSessionId: 'sess_1',
        filterAgentGroupId: 'group_1',
        history: true,
      }),
    );
  });

  it('problemsPath / problemPath', () => {
    expectCompliant(problemsPath());
    expectCompliant(problemsPath({ history: true }));
    expectCompliant(problemPath('issue-v1-x'));
    expectCompliant(problemPath('issue-v1-x', { filterAgentGroupId: 'group_1', fromEventId: 'evt_1' }));
  });
});

describe('url-contract: EntityLink kind → target stays inside contract', () => {
  it('agent_group', () => expectCompliant(groupPath('chronicle')));
  it('session', () => expectCompliant(sessionPath('sess_x')));
  it('issue', () => expectCompliant(issuesPath({ issueKey: 'issue-v1-feed' })));
  it('event, with and without fromEventId', () => {
    expectCompliant(issuesPath({ eventId: 'evt_c', fromEventId: 'evt_a' }));
    expectCompliant(issuesPath({ eventId: 'evt_c', fromEventId: undefined }));
  });
});

describe('url-contract: host-side ops-alerts deep link', () => {
  it('declares the same query param the pushed alert actually uses', () => {
    expect(PAGE_QUERY_CONTRACTS['/problems']).toContain(ISSUE_QUERY_PARAM);
  });

  it('issueDeepLinkPath resolves inside the /problems contract', () => {
    expectCompliant(issueDeepLinkPath('issue-v1-some-key'));
  });
});
