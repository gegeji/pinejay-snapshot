import { describe, expect, it } from 'vitest';

import {
  containerServiceServesGroup,
  scopeContainerServiceBearer,
  type ContainerService,
} from '../../shared/contracts/host-service.js';
import type { CliCommand } from '../../shared/contracts/cli-resource.js';
import type { InstructionFragmentContribution } from '../../shared/contracts/instruction-fragment.js';
import { ENTRY_READ_GROUPS_SETTING, entryReadGroupsFrom, parseEntryReadGroups } from '../../shared/entry-reads.js';
import { wikiHostExtension } from './extension.js';
import { parseWikiGroups, WIKI_GROUPS_SETTING } from './wiki-groups.js';

function setUp(settings: Record<string, string | undefined>) {
  const services = new Map<string, ContainerService>();
  let fragment: InstructionFragmentContribution | null = null;
  const commands = new Map<string, CliCommand>();
  const api = {
    settings: { get: (key: string) => settings[key], processEnv: () => ({}) },
    install: {
      storageRoots: () => ({ stateRoot: '/nonexistent' }),
      knowledgeBasePath: () => '/nonexistent',
    },
    models: { structuredTurn: async () => ({}) },
    agent: {},
    sessions: { query: {} },
    registerService: () => undefined,
    registerSweepJob: () => undefined,
    registerEventKinds: () => undefined,
    registerCliCommand: (command: CliCommand) => {
      commands.set(command.name, command);
    },
    registerBoardRoute: () => undefined,
    contributePanel: () => undefined,
    contributeInstructionFragment: (contribution: InstructionFragmentContribution) => {
      fragment = contribution;
    },
    registerContainerService: (registered: ContainerService) => {
      services.set(registered.name, registered);
    },
  };
  wikiHostExtension.setup(api as never);
  return { service: services.get('wiki')!, pages: services.get('wiki pages')!, fragment: fragment!, commands };
}

const group = (id: string) => ({ id }) as never;

describe('the wiki switch', () => {
  it('serves, scopes the bearer and shows the writing rules only for groups in NANOCLAW_WIKI_GROUPS', () => {
    const settings: Record<string, string | undefined> = { [WIKI_GROUPS_SETTING]: 'soul_agent' };
    const { service, fragment } = setUp(settings);
    expect(containerServiceServesGroup(service, 'soul_agent')).toBe(true);
    expect(containerServiceServesGroup(service, 'qa_reading')).toBe(false);
    expect(fragment.render(group('soul_agent'))).toContain('Topic pages (v7)');
    expect(fragment.render(group('qa_reading'))).toBeNull();
    const scoped = scopeContainerServiceBearer(
      service,
      () => ({ agentGroupId: 'soul_agent', sessionId: 's' }),
      () => false,
    );
    expect(scoped('bearer')).not.toBeNull();

    settings[WIKI_GROUPS_SETTING] = '';
    expect(containerServiceServesGroup(service, 'soul_agent')).toBe(false);
    expect(scoped('bearer')).toBeNull();
    expect(fragment.render(group('soul_agent'))).toBeNull();
  });

  it('offers a page once per topic and follows a direct request, for any wiki group', () => {
    const rules = setUp({ [WIKI_GROUPS_SETTING]: 'qa_reading' }).fragment.render(group('qa_reading'))!;
    expect(rules).toContain('Offer a page.');
    expect(rules).toContain('at most once in a conversation');
    expect(rules).toContain('do it without asking first');
    expect(rules).not.toMatch(/Soul/);
  });

  it('ignores the entry-read setting either way', () => {
    const onlyEntry = setUp({ [ENTRY_READ_GROUPS_SETTING]: 'soul_agent' });
    expect(containerServiceServesGroup(onlyEntry.service, 'soul_agent')).toBe(false);
    expect(onlyEntry.fragment.render(group('soul_agent'))).toBeNull();
    const both = setUp({ [ENTRY_READ_GROUPS_SETTING]: '', [WIKI_GROUPS_SETTING]: 'soul_agent' });
    expect(containerServiceServesGroup(both.service, 'soul_agent')).toBe(true);
  });

  it('does not open mail, Chronicle or feeds, which read only the entry-read setting', () => {
    expect([...entryReadGroupsFrom({ get: (key) => ({ [WIKI_GROUPS_SETTING]: 'soul_agent' })[key] })()]).toEqual([]);
    expect([...parseEntryReadGroups('soul_agent,qa_book_*,-qa_generic_music')]).toEqual([
      'soul_agent',
      'qa_book_*',
      '-qa_generic_music',
    ]);
  });

  it('serves groups matched by prefix, including ones created later, and lets exclusions win', () => {
    const settings: Record<string, string | undefined> = { [WIKI_GROUPS_SETTING]: PRODUCTION_EXAMPLE };
    const { service, fragment } = setUp(settings);
    const bearerOf = (agentGroupId: string) =>
      scopeContainerServiceBearer(service, () => ({ agentGroupId, sessionId: 's' }))('bearer');
    for (const id of ['soul_agent', 'qa_book_a_new_title', 'qa_generic_history']) {
      expect(containerServiceServesGroup(service, id)).toBe(true);
      expect(bearerOf(id)).not.toBeNull();
      expect(fragment.render(group(id))).toContain('Topic pages');
    }
    for (const id of ['qa_generic_weather_alert', 'qa_generic_music', 'qa_reading', 'email_digest']) {
      expect(containerServiceServesGroup(service, id)).toBe(false);
      expect(bearerOf(id)).toBeNull();
      expect(fragment.render(group(id))).toBeNull();
    }

    settings[WIKI_GROUPS_SETTING] = 'soul_agent';
    expect(containerServiceServesGroup(service, 'qa_book_a_new_title')).toBe(false);
    expect(bearerOf('qa_book_a_new_title')).toBeNull();
    expect(fragment.render(group('qa_book_a_new_title'))).toBeNull();
    expect(bearerOf('soul_agent')).not.toBeNull();
  });

  it('keeps a prefix match out of a group that may not see shared data; an exact id still counts as named', () => {
    const { service } = setUp({ [WIKI_GROUPS_SETTING]: 'soul_agent,qa_book_*' });
    const noSharedData = (agentGroupId: string) =>
      scopeContainerServiceBearer(
        service,
        () => ({ agentGroupId, sessionId: 's' }),
        () => false,
      )('bearer');
    expect(noSharedData('qa_book_a_new_title')).toBeNull();
    expect(noSharedData('soul_agent')).not.toBeNull();
  });
});

const PRODUCTION_EXAMPLE = 'soul_agent,qa_book_*,qa_generic_*,-qa_generic_weather_alert,-qa_generic_music';

describe('parseWikiGroups', () => {
  it('reads ids, prefixes and exclusions, with exclusions first', () => {
    const rules = parseWikiGroups(` ${PRODUCTION_EXAMPLE.replaceAll(',', ' , ')} `);
    expect(rules.has('qa_book_a_new_title')).toBe(true);
    expect(rules.has('qa_generic_weather_alert')).toBe(false);
    expect(rules.has('qa_generic_weather_alert_v2')).toBe(true);
    expect([...rules.ids]).toEqual(['soul_agent']);
    expect(parseWikiGroups('qa_book_*,-qa_book_*').has('qa_book_x')).toBe(false);
    expect(parseWikiGroups('soul_agent,-soul_agent').ids.size).toBe(0);
    expect(parseWikiGroups('soul_agent,qa_book_*,-*').has('soul_agent')).toBe(false);
  });

  it('has no group when the value is empty, only exclusions or a bare star', () => {
    for (const value of [undefined, '', ' , ', '-qa_generic_music,-qa_book_*', '*', '-']) {
      const rules = parseWikiGroups(value);
      expect(rules.ids.size).toBe(0);
      for (const id of ['soul_agent', 'qa_book_x', 'qa_generic_music']) expect(rules.has(id)).toBe(false);
    }
  });
});

describe('the read-only page service for the Chronicle agents', () => {
  it('serves the conversation agent and the advisor, never the writing rules, and no other group', () => {
    const { service, pages, fragment } = setUp({ [WIKI_GROUPS_SETTING]: 'soul_agent' });
    expect(pages.pathPrefix).toBe('/wiki-pages');
    expect(pages.urlEnv).toBe('NANOCLAW_HOST_WIKI_PAGES_URL');
    for (const id of ['chronicle_agent', 'chronicle_web_agent']) {
      expect(containerServiceServesGroup(pages, id)).toBe(true);
      expect(containerServiceServesGroup(service, id)).toBe(false);
      expect(fragment.render(group(id))).toBeNull();
    }
    for (const id of ['soul_agent', 'chronicle_compiler', 'chronicle_auditor', 'qa_reading']) {
      expect(containerServiceServesGroup(pages, id)).toBe(false);
    }
  });

  it('leaves a Chronicle agent the operator put in the wiki switch to the wiki service alone', () => {
    const { service, pages } = setUp({ [WIKI_GROUPS_SETTING]: 'soul_agent,chronicle_agent' });
    expect(containerServiceServesGroup(service, 'chronicle_agent')).toBe(true);
    expect(containerServiceServesGroup(pages, 'chronicle_agent')).toBe(false);
    expect(containerServiceServesGroup(pages, 'chronicle_web_agent')).toBe(true);
  });
});

describe('the backfill commands', () => {
  it('refuse an agent caller, so no agent can start or widen a backfill', async () => {
    const { commands } = setUp({ NANOCLAW_WIKI_BACKFILL: 'on' });
    const agent = { caller: 'agent', sessionId: 's', agentGroupId: 'soul_agent', messagingGroupId: 'mg' } as const;
    for (const name of [
      'wiki-backfill-run',
      'wiki-backfill-status',
      'wiki-backfill-done',
      'wiki-backfill-supplement',
      'wiki-chronicle-list',
      'wiki-chronicle-release',
      'wiki-chronicle-drop',
      'wiki-ingest-chronicle',
      'wiki-backfill-chronicle',
    ]) {
      const command = commands.get(name)!;
      expect(command.access).toBe('hidden');
      await expect(
        command.handler(command.parseArgs({ limit: '3', segment: 'sess:0', ingest: 'xi_1', rerun: true }), agent),
      ).rejects.toThrow(/operator/);
    }
  });
});
