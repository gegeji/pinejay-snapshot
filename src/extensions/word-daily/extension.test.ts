import { describe, expect, it } from 'vitest';

import {
  containerServiceServesGroup,
  scopeContainerServiceBearer,
  type ContainerService,
} from '../../shared/contracts/host-service.js';
import type { CliCommand } from '../../shared/contracts/cli-resource.js';
import type { InstructionFragmentContribution } from '../../shared/contracts/instruction-fragment.js';
import { wordDailyHostExtension } from './extension.js';
import { WORDBANK_BACKFILL_SETTING } from './wordbank-backfill.js';
import { WORDBANK_GROUPS_SETTING } from './wordbank-groups.js';
import { PHRASE_SELECTION_RULES } from './wordbank-instructions.js';

function setUp(settings: Record<string, string | undefined>) {
  let service: ContainerService | null = null;
  let fragment: InstructionFragmentContribution | null = null;
  const commands = new Map<string, CliCommand>();
  const api = {
    agent: {},
    registerCliCommand: (command: CliCommand) => {
      commands.set(command.name, command);
    },
    settings: { get: (key: string) => settings[key], processEnv: () => ({}) },
    install: {
      timezone: 'UTC',
      storageRoots: () => ({ cacheRoot: '/nonexistent' }),
      knowledgeBasePath: () => '',
    },
    models: { structuredTurn: async () => ({}) },
    messages: {},
    sessions: {},
    events: { record: () => undefined },
    registerEventKinds: () => undefined,
    contributeContainerConfig: () => undefined,
    registerService: () => undefined,
    registerSweepJob: () => undefined,
    registerBoardRoute: () => undefined,
    contributeInstructionFragment: (contribution: InstructionFragmentContribution) => {
      fragment = contribution;
    },
    registerContainerService: (registered: ContainerService) => {
      service = registered;
    },
  };
  wordDailyHostExtension.setup(api as never);
  return { service: service!, fragment: fragment!, commands };
}

const group = (id: string) => ({ id }) as never;

describe('the wordbank switch', () => {
  it('gives reading groups the service and the organizing rules together by default', () => {
    const { service, fragment } = setUp({});
    expect(containerServiceServesGroup(service, 'qa_book_invented')).toBe(true);
    expect(fragment.render(group('qa_book_invented'))).toContain('Article phrases (v4)');
    expect(containerServiceServesGroup(service, 'soul_agent')).toBe(false);
    expect(fragment.render(group('soul_agent'))).toBeNull();
  });

  it('closes the service, the bearer and the rules at once when the setting is emptied', () => {
    const settings: Record<string, string | undefined> = { [WORDBANK_GROUPS_SETTING]: 'qa_generic_lang' };
    const { service, fragment } = setUp(settings);
    expect(containerServiceServesGroup(service, 'qa_generic_lang')).toBe(true);
    expect(containerServiceServesGroup(service, 'qa_book_invented')).toBe(false);
    const scoped = scopeContainerServiceBearer(service, () => ({ agentGroupId: 'qa_generic_lang', sessionId: 's' }));
    expect(scoped('bearer')).not.toBeNull();

    settings[WORDBANK_GROUPS_SETTING] = '';
    expect(containerServiceServesGroup(service, 'qa_generic_lang')).toBe(false);
    expect(scoped('bearer')).toBeNull();
    expect(fragment.render(group('qa_generic_lang'))).toBeNull();
  });

  it('offers once per discussion, confirms before writing and writes nothing unanswered', () => {
    const rules = setUp({}).fragment.render(group('qa_book_invented'))!;
    expect(rules).toContain('Offer at most once per discussion.');
    expect(rules).toContain('does not take it up, do not offer again');
    expect(rules).toContain('nothing is written before the user agrees');
    expect(rules).toContain('When the user does not answer, write nothing.');
    expect(rules).toContain('"已有"');
    expect(rules).toContain(PHRASE_SELECTION_RULES);
    expect(rules).toContain('write without showing a list first');
  });
});

describe('the phrase backfill switch', () => {
  it('serves Soul only while the backfill is on, without giving it the organizing rules', () => {
    const settings: Record<string, string | undefined> = {};
    const { service, fragment } = setUp(settings);
    expect(containerServiceServesGroup(service, 'soul_agent')).toBe(false);
    settings[WORDBANK_BACKFILL_SETTING] = 'on';
    expect(containerServiceServesGroup(service, 'soul_agent')).toBe(true);
    expect(fragment.render(group('soul_agent'))).toBeNull();
  });

  it('refuses the backfill commands to an agent', async () => {
    const { commands } = setUp({ [WORDBANK_BACKFILL_SETTING]: 'on' });
    for (const name of ['wordbank-backfill-run', 'wordbank-backfill-status', 'wordbank-backfill-recheck']) {
      const command = commands.get(name)!;
      expect(command.access).toBe('hidden');
      await expect(
        command.handler(command.parseArgs!({ limit: 1 }) as never, { caller: 'qa_book_x' } as never),
      ).rejects.toThrow(/Only the operator/);
    }
  });
});

describe('which phrases count', () => {
  it('keeps only wording asked about or explained as language, and leaves out titles, topics and summaries', () => {
    expect(PHRASE_SELECTION_RULES).toContain('asked about the wording itself');
    expect(PHRASE_SELECTION_RULES).toContain('explained it as a point of language');
    expect(PHRASE_SELECTION_RULES).toContain('the title of an article');
    expect(PHRASE_SELECTION_RULES).toContain('a translation, a summary or an analogy');
    expect(PHRASE_SELECTION_RULES).toContain('When unsure, leave it out.');
    expect(PHRASE_SELECTION_RULES).toContain('must be the user turn that really talks about this phrase');
    expect(PHRASE_SELECTION_RULES).toMatch(/- Keep .*\n- Keep .*\n- Keep .*\n- Keep .*\n- Leave out /);
  });

  it('keeps a phrase explained as language after a question about content, and expressions of a passage explained on request', () => {
    expect(PHRASE_SELECTION_RULES).toContain("counts even when the user's question was about the content");
    expect(PHRASE_SELECTION_RULES).toContain(
      'the reply too spoke only about the content, never about the phrase itself',
    );
    expect(PHRASE_SELECTION_RULES).toContain('each expression explained that way counts as explained on purpose');
    expect(PHRASE_SELECTION_RULES).toContain('Its askedSeq is the user turn that asked for the explanation.');
    expect(PHRASE_SELECTION_RULES).toContain('are not unsure: keep them.');
    expect(PHRASE_SELECTION_RULES).toContain('Keep "miss the boat"');
    expect(PHRASE_SELECTION_RULES).toContain('Keep "気が気でない"');
  });
});
