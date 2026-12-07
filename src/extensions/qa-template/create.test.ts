import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAgentGroup, getAgentGroup } from '../../shared/db/agent-groups.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { seedGroupConfig } from '../../shared/groups-host/group-config-test-support.js';
import { closeDb } from '../../shared/db/index.js';
import {
  createLogicalChannel,
  createLogicalChannelBinding,
  getLogicalChannel,
  getLogicalChannelBinding,
} from '../../shared/db/logical-channels.js';
import { createMessagingGroup } from '../../shared/db/messaging-groups.js';
import { validateLearningDomainAdapter } from '../learning/adapter.js';
import { getLearningCourse } from '../learning/course.js';
import { createQaTemplateInstance, handoffQaReadingArtifacts, parseTelegramThread } from './create.js';
import { learningInstall } from '../learning/host-context.js';
import { qaTemplateHost } from './host-context.js';
import { reconcileMandatoryKnowledgeBaseMounts } from './mount-policy.js';
import { qaTemplateHostExtension } from './extension.js';
import type { ContainerConfigContribution } from '../../shared/contracts/host-service.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

vi.mock('../../shared/config.js', async () => ({
  DATA_DIR: '/tmp/nanoclaw-qa-template-test/data',
  GROUPS_DIR: '/tmp/nanoclaw-qa-template-test/groups',
  getMyKnowledgeBasePath: () => '/tmp/nanoclaw-qa-template-test/kb',
  getKnowledgeBaseMountScope: () => 'full',
  getProviderModelDefaults: () => ({ codex: 'gpt-test', claude: 'claude-test' }),
}));

const testInstall = {
  groupsDir: '/tmp/nanoclaw-qa-template-test/groups',
  knowledgeBasePath: () => '/tmp/nanoclaw-qa-template-test/kb',
  knowledgeBaseMountScope: () => 'full' as const,
};
qaTemplateHost.set(testInstall);
learningInstall.set(testInstall);

const ROOT = '/tmp/nanoclaw-qa-template-test';

beforeEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  initMigratedTestDb();
  createMessagingGroup({
    id: 'mg-telegram-books',
    channel_type: 'telegram',
    platform_id: 'telegram:-1000000000001',
    name: 'Books',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: '2026-05-10T00:00:00.000Z',
  });
});

afterEach(() => {
  closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('parseTelegramThread', () => {
  it('parses telegram supergroup topic thread ids', () => {
    expect(parseTelegramThread('telegram:-1000000000001:388')).toEqual({
      channelType: 'telegram',
      platformId: 'telegram:-1000000000001',
      threadId: 'telegram:-1000000000001:388',
      topicId: '388',
    });
  });
});

describe('createQaTemplateInstance', () => {
  it('creates an agent group, logical channel, prompt file, data folder, and topic binding', () => {
    const result = createQaTemplateInstance({
      kind: 'book',
      name: 'The Design of Everyday Things',
      thread: 'telegram:-1000000000001:388',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });

    expect(result).toMatchObject({
      agentGroupId: 'qa_book_the_design_of_everyday_things',
      logicalChannelId: 'qa_book_the_design_of_everyday_things',
      created: true,
    });
    expect(getAgentGroup(result.agentGroupId)).toMatchObject({
      id: result.agentGroupId,
      name: 'QA Book: The Design of Everyday Things',
      folder: result.agentGroupId,
    });
    expect(getLogicalChannel(result.logicalChannelId)).toMatchObject({
      id: result.logicalChannelId,
      name: 'QA Book: The Design of Everyday Things',
      agent_group_id: result.agentGroupId,
    });
    expect(
      getLogicalChannelBinding('telegram', 'telegram:-1000000000001', 'telegram:-1000000000001:388'),
    ).toMatchObject({
      logical_channel_id: result.logicalChannelId,
    });
    const prompt = fs.readFileSync(
      path.join(ROOT, 'groups', result.agentGroupId, '.agent-instructions', 'CLAUDE.static.md'),
      'utf8',
    );
    expect(prompt).toContain('# QA Book: The Design of Everyday Things');
    expect(prompt).toContain('The Design of Everyday Things');
    expect(fs.existsSync(path.join(ROOT, 'groups', result.agentGroupId, 'data'))).toBe(true);
  });

  it('mounts MyKnowledgeBase for book QA instances so read-epub can see the library', () => {
    const result = createQaTemplateInstance({
      kind: 'book',
      name: 'Nexus',
      thread: 'telegram:-1000000000001:388',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });

    const configRow = getGroupConfig(result.agentGroupId);
    const mounts = configRow
      ? (configRow.additionalMounts as Array<{
          hostPath: string;
          containerPath: string;
          readonly?: boolean;
        }>)
      : [];

    expect(mounts).toEqual([
      {
        hostPath: '/tmp/nanoclaw-qa-template-test/kb',
        containerPath: 'kb',
        readonly: true,
      },
      {
        hostPath: '/tmp/nanoclaw-qa-template-test/kb/epub',
        containerPath: 'kb/epub',
        readonly: false,
      },
      {
        hostPath: '/tmp/nanoclaw-qa-template-test/kb/language',
        containerPath: 'kb/language',
        readonly: false,
      },
    ]);
  });

  it('adds the writable EPUB library mount to an existing Book row on startup repair', () => {
    const result = createQaTemplateInstance({
      kind: 'book',
      name: 'Empire of AI',
      thread: 'telegram:-1000000000001:391',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });
    seedGroupConfig(result.agentGroupId, {
      additionalMounts: [
        { hostPath: '/tmp/nanoclaw-qa-template-test/kb', containerPath: 'kb', readonly: true },
        { hostPath: '/tmp/nanoclaw-qa-template-test/kb/talk', containerPath: 'kb/talk', readonly: false },
        { hostPath: '/tmp/nanoclaw-qa-template-test/kb/language', containerPath: 'kb/language', readonly: false },
      ],
    });

    expect(reconcileMandatoryKnowledgeBaseMounts()).toEqual({ groupCount: 1, repairedCount: 1, failedCount: 0 });
    const repairedRow = getGroupConfig(result.agentGroupId);
    const mounts = repairedRow
      ? (repairedRow.additionalMounts as Array<{ containerPath: string; readonly: boolean }>)
      : [];
    expect(mounts.map((mount) => [mount.containerPath, mount.readonly])).toEqual([
      ['kb', true],
      ['kb/epub', false],
      ['kb/language', false],
    ]);
  });

  it('creates a generic QA instance for non-book topics', () => {
    const result = createQaTemplateInstance({
      kind: 'generic',
      name: '随手问题',
      thread: 'telegram:-1000000000001:389',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });

    expect(result).toMatchObject({
      agentGroupId: 'qa_generic_topic_389',
      logicalChannelId: 'qa_generic_topic_389',
      created: true,
    });
    expect(getAgentGroup(result.agentGroupId)).toMatchObject({
      id: result.agentGroupId,
      name: 'QA: 随手问题',
      folder: result.agentGroupId,
    });
    const prompt = fs.readFileSync(
      path.join(ROOT, 'groups', result.agentGroupId, '.agent-instructions', 'CLAUDE.static.md'),
      'utf8',
    );
    expect(prompt).toContain('# QA: 随手问题');
    expect(prompt).toContain('随手问题');
    const configRow = getGroupConfig(result.agentGroupId);
    const mounts = configRow ? (configRow.additionalMounts as unknown[]) : [];
    expect(mounts).toEqual([]);
  });

  it('creates a runtime-planned course without inventing its learning purpose', () => {
    const result = createQaTemplateInstance({
      kind: 'course',
      name: 'Vector Search Foundations',
      thread: 'telegram:-1000000000001:390',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });

    expect(result).toMatchObject({
      agentGroupId: 'course_vector_search_foundations',
      logicalChannelId: 'course_vector_search_foundations',
      created: true,
    });
    expect(getAgentGroup(result.agentGroupId)).toMatchObject({
      id: result.agentGroupId,
      name: 'Course: Vector Search Foundations',
      folder: result.agentGroupId,
    });
    expect(getLogicalChannel(result.logicalChannelId)).toMatchObject({
      id: result.logicalChannelId,
      name: 'Course: Vector Search Foundations',
      kind: 'front',
      agent_group_id: result.agentGroupId,
    });

    const groupDir = path.join(ROOT, 'groups', result.agentGroupId);
    const prompt = fs.readFileSync(path.join(groupDir, '.agent-instructions', 'CLAUDE.static.md'), 'utf8');
    expect(prompt).toContain('planning -> awaiting_start_confirmation -> active');
    expect(prompt).toContain('explicitly ask whether the learner wants to start');
    expect(prompt).toContain('update_learning_course');

    const rawAdapter = JSON.parse(fs.readFileSync(path.join(groupDir, 'learning-domain.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const adapter = validateLearningDomainAdapter(rawAdapter);
    expect(rawAdapter.course_plan_mode).toBe('runtime');
    expect(adapter).toMatchObject({
      id: 'course_vector_search_foundations',
      label: 'Course: Vector Search Foundations',
      learner_key: 'owner',
    });
    expect(adapter.anchor_goal).toContain('Not yet registered');
    expect(adapter.anchor_goal).not.toContain('Vector Search Foundations');
    expect(adapter.course_design).toBeUndefined();
    expect(adapter.safety_boundaries).toEqual(
      expect.arrayContaining([expect.stringContaining('Do not invent a course purpose')]),
    );
    expect(getLearningCourse(result.logicalChannelId, 'owner')).toMatchObject({
      status: 'planning',
      version: 0,
      purpose: '',
      outcomes: [],
      main_path: [],
    });

    const configRow = getGroupConfig(result.agentGroupId);
    expect(configRow ? configRow.additionalMounts : []).toEqual([
      {
        hostPath: '/tmp/nanoclaw-qa-template-test/kb',
        containerPath: 'kb',
        readonly: true,
      },
    ]);
  });

  it('repairs a removed Course library mount before a container start materializes its config', async () => {
    const result = createQaTemplateInstance({
      kind: 'course',
      name: 'Art Introduction',
      thread: 'telegram:-1000000000001:390',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });
    seedGroupConfig(result.agentGroupId, {
      additionalMounts: [{ hostPath: '/tmp/other', containerPath: 'other', readonly: true }],
    });

    expect(reconcileMandatoryKnowledgeBaseMounts()).toEqual({ groupCount: 1, repairedCount: 1, failedCount: 0 });
    const startupRepairedRow = getGroupConfig(result.agentGroupId);
    expect(startupRepairedRow ? startupRepairedRow.additionalMounts : []).toEqual([
      {
        hostPath: '/tmp/nanoclaw-qa-template-test/kb',
        containerPath: 'kb',
        readonly: true,
      },
      { hostPath: '/tmp/other', containerPath: 'other', readonly: true },
    ]);

    seedGroupConfig(result.agentGroupId, {
      additionalMounts: [{ hostPath: '/tmp/other', containerPath: 'other', readonly: true }],
    });
    const contributions: ContainerConfigContribution[] = [];
    qaTemplateHostExtension.setup({
      install: testInstall,
      registerService: () => undefined,
      provideLogicalChannelTemplates: () => undefined,
      contributeContainerConfig: (contribution: ContainerConfigContribution) => contributions.push(contribution),
    } as never);
    await contributions[0].prepare?.({ agentGroupId: result.agentGroupId, sessionId: 'session-1' });
    const materialized = getGroupConfig(result.agentGroupId)!;

    expect(materialized.additionalMounts).toEqual([
      {
        hostPath: '/tmp/nanoclaw-qa-template-test/kb',
        containerPath: 'kb',
        readonly: true,
      },
      { hostPath: '/tmp/other', containerPath: 'other', readonly: true },
    ]);
    const repairedRow = getGroupConfig(result.agentGroupId);
    expect(repairedRow ? repairedRow.additionalMounts : []).toEqual(materialized.additionalMounts);
  });

  it('is idempotent when the same topic is already bound to the same generated channel', () => {
    const first = createQaTemplateInstance({
      kind: 'book',
      name: 'Same Book',
      thread: 'telegram:-1000000000001:388',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });
    const second = createQaTemplateInstance({
      kind: 'book',
      name: 'Same Book',
      thread: 'telegram:-1000000000001:388',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });

    expect(second).toEqual({ ...first, created: false });
  });

  it('hands extracted ebooks from generic QA to book QA when a topic is rebound', () => {
    const generic = createQaTemplateInstance({
      kind: 'generic',
      name: 'TE-20260725',
      thread: 'telegram:-1000000000001:388',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });
    const sourceChapter = path.join(
      ROOT,
      'groups',
      generic.folder,
      'ebooks',
      'TheEconomist.2026.07.25',
      'chapter_25.txt',
    );
    fs.mkdirSync(path.dirname(sourceChapter), { recursive: true });
    fs.writeFileSync(
      sourceChapter,
      'Officials would pester him for bribes. The hotel blaze was a suspected arson attack.\n',
      'utf8',
    );

    const book = createQaTemplateInstance({
      kind: 'book',
      name: 'TE-20260725',
      thread: 'telegram:-1000000000001:388',
      allowRebind: true,
      now: new Date('2026-05-10T00:01:00.000Z'),
    });

    const targetChapter = path.join(ROOT, 'groups', book.folder, 'ebooks', 'TheEconomist.2026.07.25', 'chapter_25.txt');
    expect(fs.readFileSync(targetChapter, 'utf8')).toContain('pester him for bribes');
    expect(fs.readFileSync(targetChapter, 'utf8')).toContain('arson attack');
    expect(fs.readFileSync(sourceChapter, 'utf8')).toEqual(fs.readFileSync(targetChapter, 'utf8'));
    expect(
      getLogicalChannelBinding('telegram', 'telegram:-1000000000001', 'telegram:-1000000000001:388'),
    ).toMatchObject({ logical_channel_id: book.logicalChannelId });
  });

  it('preserves target reading files and skips source symlinks during a rebind handoff', () => {
    const generic = createQaTemplateInstance({
      kind: 'generic',
      name: 'Safe Handoff',
      thread: 'telegram:-1000000000001:388',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });
    const sourceIssue = path.join(ROOT, 'groups', generic.folder, 'ebooks', 'issue');
    fs.mkdirSync(sourceIssue, { recursive: true });
    fs.writeFileSync(path.join(sourceIssue, 'chapter.txt'), 'source version\n', 'utf8');
    fs.writeFileSync(path.join(sourceIssue, 'missing.txt'), 'copy me\n', 'utf8');
    fs.writeFileSync(path.join(ROOT, 'outside.txt'), 'must stay outside\n', 'utf8');
    fs.symlinkSync(path.join(ROOT, 'outside.txt'), path.join(sourceIssue, 'outside-link.txt'));

    createAgentGroup({
      id: 'qa_book_safe_handoff',
      name: 'QA Book: Safe Handoff',
      folder: 'qa_book_safe_handoff',
      created_at: '2026-05-10T00:00:30.000Z',
    });
    createLogicalChannel({
      id: 'qa_book_safe_handoff',
      name: 'QA Book: Safe Handoff',
      kind: 'front',
      agent_group_id: 'qa_book_safe_handoff',
      created_at: '2026-05-10T00:00:30.000Z',
    });
    const targetIssue = path.join(ROOT, 'groups', 'qa_book_safe_handoff', 'ebooks', 'issue');
    fs.mkdirSync(targetIssue, { recursive: true });
    fs.writeFileSync(path.join(targetIssue, 'chapter.txt'), 'target version\n', 'utf8');

    createQaTemplateInstance({
      kind: 'book',
      name: 'Safe Handoff',
      thread: 'telegram:-1000000000001:388',
      allowRebind: true,
      now: new Date('2026-05-10T00:01:00.000Z'),
    });

    expect(fs.readFileSync(path.join(targetIssue, 'chapter.txt'), 'utf8')).toBe('target version\n');
    expect(fs.readFileSync(path.join(targetIssue, 'missing.txt'), 'utf8')).toBe('copy me\n');
    expect(fs.existsSync(path.join(targetIssue, 'outside-link.txt'))).toBe(false);
  });

  it('hands extracted ebooks from book QA to generic QA on reverse rebinding', () => {
    const book = createQaTemplateInstance({
      kind: 'book',
      name: 'Reverse Reading',
      thread: 'telegram:-1000000000001:388',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });
    const sourceChapter = path.join(ROOT, 'groups', book.folder, 'ebooks', 'book', 'chapter.txt');
    fs.mkdirSync(path.dirname(sourceChapter), { recursive: true });
    fs.writeFileSync(sourceChapter, 'reverse handoff source\n', 'utf8');

    const generic = createQaTemplateInstance({
      kind: 'generic',
      name: 'Reverse Reading',
      thread: 'telegram:-1000000000001:388',
      allowRebind: true,
      now: new Date('2026-05-10T00:01:00.000Z'),
    });

    expect(fs.readFileSync(path.join(ROOT, 'groups', generic.folder, 'ebooks', 'book', 'chapter.txt'), 'utf8')).toBe(
      'reverse handoff source\n',
    );
  });

  it('fails when the topic is already bound to another logical channel', () => {
    createAgentGroup({
      id: 'existing_qa',
      name: 'Existing QA',
      folder: 'existing_qa',
      created_at: '2026-05-10T00:00:00.000Z',
    });
    createLogicalChannel({
      id: 'existing_qa',
      name: 'Existing QA',
      kind: 'front',
      agent_group_id: 'existing_qa',
      created_at: '2026-05-10T00:00:00.000Z',
    });
    createLogicalChannelBinding({
      id: 'lcb-existing-qa-388',
      logical_channel_id: 'existing_qa',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      thread_id: 'telegram:-1000000000001:388',
      role: 'primary',
      created_at: '2026-05-10T00:00:00.000Z',
    });

    expect(() =>
      createQaTemplateInstance({
        kind: 'book',
        name: 'Different',
        thread: 'telegram:-1000000000001:388',
        now: new Date('2026-05-10T00:00:00.000Z'),
      }),
    ).toThrow('Telegram topic is already bound');
  });

  it('fails when the generated channel already owns another topic in the same supergroup', () => {
    createQaTemplateInstance({
      kind: 'book',
      name: 'Same Book',
      thread: 'telegram:-1000000000001:388',
      now: new Date('2026-05-10T00:00:00.000Z'),
    });

    expect(() =>
      createQaTemplateInstance({
        kind: 'book',
        name: 'Same Book',
        thread: 'telegram:-1000000000001:399',
        now: new Date('2026-05-10T00:00:00.000Z'),
      }),
    ).toThrow('already bound to another Telegram topic');
  });
});

describe('handoffQaReadingArtifacts', () => {
  it('is a no-op returning zero counts when source and target folders are identical', () => {
    const result = handoffQaReadingArtifacts('same_folder', 'same_folder');
    expect(result).toEqual({
      filesCopied: 0,
      directoriesCreated: 0,
      existingTargetsPreserved: 0,
      symlinksSkipped: 0,
    });
  });

  it('returns zero counts when the source group has no ebooks directory at all', () => {
    fs.mkdirSync(path.join(ROOT, 'groups', 'empty_source'), { recursive: true });
    const result = handoffQaReadingArtifacts('empty_source', 'some_target');
    expect(result).toEqual({
      filesCopied: 0,
      directoriesCreated: 0,
      existingTargetsPreserved: 0,
      symlinksSkipped: 0,
    });
    expect(fs.existsSync(path.join(ROOT, 'groups', 'some_target', 'ebooks'))).toBe(false);
  });

  it('copies missing files and new directories while preserving existing target files and skipping symlinks', () => {
    const sourceEbooks = path.join(ROOT, 'groups', 'merge_source', 'ebooks');
    const targetEbooks = path.join(ROOT, 'groups', 'merge_target', 'ebooks');
    fs.mkdirSync(path.join(sourceEbooks, 'book', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(sourceEbooks, 'book', 'new_chapter.txt'), 'new\n', 'utf8');
    fs.writeFileSync(path.join(sourceEbooks, 'book', 'nested', 'leaf.txt'), 'leaf\n', 'utf8');
    fs.writeFileSync(path.join(sourceEbooks, 'book', 'shared.txt'), 'source version\n', 'utf8');
    fs.writeFileSync(path.join(ROOT, 'outside.txt'), 'must stay outside\n', 'utf8');
    fs.symlinkSync(path.join(ROOT, 'outside.txt'), path.join(sourceEbooks, 'book', 'escape-link.txt'));

    fs.mkdirSync(path.join(targetEbooks, 'book'), { recursive: true });
    fs.writeFileSync(path.join(targetEbooks, 'book', 'shared.txt'), 'target version\n', 'utf8');

    const result = handoffQaReadingArtifacts('merge_source', 'merge_target');

    expect(result).toEqual({
      filesCopied: 2,
      directoriesCreated: 1,
      existingTargetsPreserved: 1,
      symlinksSkipped: 1,
    });
    expect(fs.readFileSync(path.join(targetEbooks, 'book', 'shared.txt'), 'utf8')).toBe('target version\n');
    expect(fs.readFileSync(path.join(targetEbooks, 'book', 'new_chapter.txt'), 'utf8')).toBe('new\n');
    expect(fs.readFileSync(path.join(targetEbooks, 'book', 'nested', 'leaf.txt'), 'utf8')).toBe('leaf\n');
    expect(fs.existsSync(path.join(targetEbooks, 'book', 'escape-link.txt'))).toBe(false);
  });

  it('rejects a folder that would resolve outside the groups root', () => {
    expect(() => handoffQaReadingArtifacts('../outside', 'merge_target')).toThrow(
      'QA group folder escapes groups root',
    );
  });
});
