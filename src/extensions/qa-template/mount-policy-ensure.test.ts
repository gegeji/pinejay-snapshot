import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockMkdir = vi.fn();
vi.mock('node:fs', () => ({ default: { mkdirSync: (...a: unknown[]) => mockMkdir(...a) } }));

const mockScope = vi.fn();

vi.mock('../../shared/db/agent-groups.js', () => ({ getAllAgentGroups: vi.fn().mockReturnValue([]) }));
vi.mock('../../shared/log.js', () => ({ log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('../../shared/groups-host/config-revisions.js', () => ({
  getCurrentGroupConfigRevisionId: () => 'rev-1',
}));

const mockGetMounts = vi.fn();
const mockSetMounts = vi.fn();
vi.mock('../../shared/groups-host/group-config.js', () => ({
  getGroupConfig: (...a: unknown[]) => mockGetMounts(...a),
}));
vi.mock('../../shared/groups-host/group-config-save.js', () => ({
  saveGroupConfig: (...a: unknown[]) => mockSetMounts(...a),
}));

import { qaTemplateHost } from './host-context.js';
import { ensureQaKnowledgeBaseMounts } from './mount-policy.js';

qaTemplateHost.set({
  groupsDir: '/groups',
  knowledgeBasePath: () => '/kb',
  knowledgeBaseMountScope: () => mockScope(),
});

beforeEach(() => {
  vi.clearAllMocks();
  mockGetMounts.mockReturnValue({
    additionalMounts: [],
    mcpServers: {},
    packages: { apt: [], npm: [] },
    skills: 'all',
  });
});

const created = () => mockMkdir.mock.calls.map((c) => c[0] as string).sort();

describe('ensureQaKnowledgeBaseMounts — directory creation', () => {
  it('creates a Course group read-only subtrees under epub-language', () => {
    mockScope.mockReturnValue('epub-language');
    ensureQaKnowledgeBaseMounts('course_hci', 'course');
    expect(created()).toEqual(['/kb/epub', '/kb/language']);
  });

  it('creates a Book group writable subtrees under epub-language', () => {
    mockScope.mockReturnValue('epub-language');
    ensureQaKnowledgeBaseMounts('qa_book_x', 'book');
    expect(created()).toEqual(['/kb/epub', '/kb/language']);
  });

  it('never creates the read-only knowledge-base root under full', () => {
    mockScope.mockReturnValue('full');
    ensureQaKnowledgeBaseMounts('course_hci', 'course');
    expect(mockMkdir).not.toHaveBeenCalled();
  });

  it('creates only the writable subtrees for a Book group under full', () => {
    mockScope.mockReturnValue('full');
    ensureQaKnowledgeBaseMounts('qa_book_x', 'book');
    expect(created()).toEqual(['/kb/epub', '/kb/language']);
    expect(created()).not.toContain('/kb');
  });
});
