import { describe, expect, it } from 'vitest';

import { containerServiceServesGroup, scopeContainerServiceBearer, type ContainerService } from './host-service.js';

describe('container services with a group list read per request', () => {
  it('serves and authenticates only the groups the function returns at that moment', () => {
    let groups = ['owner_group', 'soul_agent'];
    const service: ContainerService = {
      name: 's',
      pathPrefix: '/s',
      urlEnv: 'S_URL',
      agentGroupIds: () => groups,
      createHandler: () => () => undefined,
    };
    const resolve = scopeContainerServiceBearer(service, (bearer) => ({ agentGroupId: bearer, sessionId: 'x' }));
    expect(containerServiceServesGroup(service, 'soul_agent')).toBe(true);
    expect(resolve('soul_agent')).not.toBeNull();
    expect(resolve('other')).toBeNull();
    groups = ['owner_group'];
    expect(containerServiceServesGroup(service, 'soul_agent')).toBe(false);
    expect(resolve('soul_agent')).toBeNull();
    expect(resolve('owner_group')).not.toBeNull();
  });

  it('is scoped by a match function alone, and serves no group when it matches none', () => {
    let prefix = 'qa_book_';
    const service: ContainerService = {
      name: 's',
      pathPrefix: '/s',
      urlEnv: 'S_URL',
      matchesAgentGroup: (agentGroupId) => agentGroupId.startsWith(prefix),
      createHandler: () => () => undefined,
    };
    const resolve = scopeContainerServiceBearer(service, (bearer) => ({ agentGroupId: bearer, sessionId: 'x' }));
    expect(containerServiceServesGroup(service, 'qa_book_new')).toBe(true);
    expect(containerServiceServesGroup(service, 'other')).toBe(false);
    expect(resolve('qa_book_new')).not.toBeNull();
    expect(resolve('other')).toBeNull();
    prefix = 'none_';
    expect(containerServiceServesGroup(service, 'qa_book_new')).toBe(false);
    expect(resolve('qa_book_new')).toBeNull();
  });
});
