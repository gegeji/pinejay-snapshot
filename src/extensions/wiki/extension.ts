import path from 'node:path';

import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { log } from '../../shared/log.js';
import { backfillSettingsFrom, createBackfill } from './backfill.js';
import { createWikiBoardRoute } from './board-route.js';
import { dropHandoffs, handoffModeFrom, listHandoffs, releaseHandoffs } from './chronicle-handoffs.js';
import { createChronicleReplay } from './chronicle-replay.js';
import { resolveLinkedEntities } from '../chronicle/db/linked-entities.js';
import { createWikiServiceHandler, WIKI_PAGES_PATH_PREFIX, WIKI_PATH_PREFIX } from './container-service.js';
import { shutdownWikiDb, startWikiDb, wikiDb } from './db.js';
import { WIKI_EVENT_KINDS } from './event-kinds.js';
import { createExternal, issueToken, listIngests, listTokens, revokeToken } from './external.js';
import { WIKI_FRAGMENT_NAME, WIKI_INSTRUCTIONS } from './instructions.js';
import { Library } from './library.js';
import { nmemWikiMemoryCli } from './memory-cli.js';
import { createSuggestions, suggestionSettingsFrom } from './suggestions.js';
import { isWikiPageReader, wikiGroupsFrom, WIKI_PAGE_READER_GROUP_IDS } from './wiki-groups.js';
import { createMemoryWriteback, writebackSettingsFrom } from './writeback.js';

export const WIKI_DB_FILE = path.join('wiki', 'wiki.db');

export const wikiHostExtension = defineHostExtension({
  id: 'wiki',
  capabilities: ['agent', 'board', 'models', 'sessions'],
  setup(api) {
    const wikiGroups = wikiGroupsFrom(api.settings);
    const isWikiGroup = (agentGroupId: string) => wikiGroups().has(agentGroupId);
    const isPageReader = (agentGroupId: string) => isWikiPageReader(agentGroupId) && !isWikiGroup(agentGroupId);
    const handoffMode = handoffModeFrom(api.settings);
    const entities = () => (api.isExtensionEnabled('chronicle') ? resolveLinkedEntities : null);
    const backfill = createBackfill({
      db: wikiDb,
      settings: backfillSettingsFrom(api.settings),
      isWikiGroup,
      timezone: () => api.install.timezone,
      agent: api.agent,
      query: api.sessions.query,
    });
    const suggestions = createSuggestions({
      db: wikiDb,
      settings: suggestionSettingsFrom(api.settings),
      isWikiGroup,
      agent: api.agent,
      query: api.sessions.query,
    });
    const external = createExternal({
      db: wikiDb,
      isWikiGroup,
      agent: api.agent,
      query: api.sessions.query,
    });
    const chronicleReplay = createChronicleReplay({
      db: wikiDb,
      handoffMode,
      isWikiGroup,
      agent: api.agent,
      query: api.sessions.query,
    });
    const writeback = createMemoryWriteback({
      db: wikiDb,
      settings: writebackSettingsFrom(api.settings),
      cli: nmemWikiMemoryCli,
      entities,
    });
    api.registerEventKinds(WIKI_EVENT_KINDS);
    let library: Library | null = null;
    const currentLibrary = () => {
      library ??= new Library(wikiDb(), () => path.join(api.install.knowledgeBasePath(), 'epub'));
      return library;
    };

    api.registerService({
      name: 'wiki store',
      phase: 'prepare',
      failure: 'fail-start',
      start() {
        startWikiDb(path.join(api.install.storageRoots().stateRoot, WIKI_DB_FILE));
      },
      stop: () => {
        library = null;
        shutdownWikiDb();
      },
    });

    api.registerService<null>({
      name: 'wiki library list',
      phase: 'background',
      failure: 'degrade',
      start() {
        setImmediate(() => {
          try {
            currentLibrary().refreshInventory();
          } catch (err) {
            log.warn('Wiki library list refresh failed', { err });
          }
        });
        return null;
      },
    });

    api.registerSweepJob({
      name: 'wiki backfill',
      failureLabel: 'Wiki backfill tick failed',
      run: ({ now }) => backfill.tick(now),
    });

    api.registerSweepJob({
      name: 'wiki comments',
      failureLabel: 'Wiki comment tick failed',
      run: ({ now }) => suggestions.tick(now),
    });

    api.registerSweepJob({
      name: 'wiki external ingest',
      failureLabel: 'Wiki external ingest tick failed',
      run: ({ now }) => external.tick(now),
    });

    api.registerSweepJob({
      name: 'wiki chronicle runs',
      failureLabel: 'Wiki chronicle run tick failed',
      run: ({ now }) => chronicleReplay.tick(now),
    });

    api.registerSweepJob({
      name: 'wiki memory writeback',
      failureLabel: 'Wiki memory writeback tick failed',
      run: ({ now, rehearsal }) => (rehearsal ? undefined : writeback.tick(now)),
    });

    const idList = (value: string | undefined) =>
      value
        ? value
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean)
        : [];
    const operatorOnly = (caller: string) => {
      if (caller !== 'host') throw new Error('Only the operator can run the wiki backfill commands');
    };
    api.registerCliCommand({
      name: 'wiki-backfill-run',
      description:
        'Queue the next N discussion segments for the wiki backfill: --limit <N> [--group <agent group id>]. ' +
        'The backfill switch NANOCLAW_WIKI_BACKFILL must be on; tasks run one at a time.',
      access: 'hidden',
      parseArgs: (raw) => ({
        limit: Number(raw.limit),
        group: typeof raw.group === 'string' && raw.group ? raw.group : undefined,
      }),
      handler: async (args, ctx) => {
        operatorOnly(ctx.caller);
        const { limit, group } = args as { limit: number; group?: string };
        return { queued: backfill.queue(limit, { agentGroupId: group }, new Date()) };
      },
    });
    api.registerCliCommand({
      name: 'wiki-backfill-done',
      description:
        'Done wiki backfill segments, newest first, with their pages and how many of their questions cite the ' +
        'turns they were asked in [--group <agent group id>].',
      access: 'hidden',
      parseArgs: (raw) => ({ group: typeof raw.group === 'string' && raw.group ? raw.group : undefined }),
      handler: async (args, ctx) => {
        operatorOnly(ctx.caller);
        return { segments: backfill.done({ agentGroupId: (args as { group?: string }).group }) };
      },
    });
    api.registerCliCommand({
      name: 'wiki-backfill-supplement',
      description:
        'Queue one done wiki backfill segment for a supplement: --segment <segment>. The task only adds to the ' +
        'questions on its pages the conversation turns they were asked in; it writes no page, section or question.',
      access: 'hidden',
      parseArgs: (raw) => ({ segment: typeof raw.segment === 'string' ? raw.segment : '' }),
      handler: async (args, ctx) => {
        operatorOnly(ctx.caller);
        const { segment } = args as { segment: string };
        if (!segment) throw new Error('--segment <segment> is required; list done segments with wiki-backfill done');
        return { queued: backfill.supplement(segment, new Date()) };
      },
    });
    api.registerCliCommand({
      name: 'wiki-backfill-chronicle',
      description:
        'Queue done wiki backfill segments for a chronicle run, which reads the discussion once more only to hand ' +
        'its turns about people and events to Chronicle and writes no page: --limit <N> [--group <agent group id>] ' +
        'or --segment <segment>; with --rerun, run done chronicle runs again: --rerun --segment <segment>[,<segment>…]. ' +
        'The hand-off switch must not be off; runs go one at a time.',
      access: 'hidden',
      parseArgs: (raw) => ({
        limit: Number(raw.limit),
        group: typeof raw.group === 'string' && raw.group ? raw.group : undefined,
        segment: typeof raw.segment === 'string' && raw.segment ? raw.segment : undefined,
        rerun: raw.rerun === true || raw.rerun === 'true',
      }),
      handler: async (args, ctx) => {
        operatorOnly(ctx.caller);
        const { limit, group, segment, rerun } = args as {
          limit: number;
          group?: string;
          segment?: string;
          rerun: boolean;
        };
        if (rerun) {
          return { queued: chronicleReplay.rerun({ source: 'segment', ids: idList(segment) }, new Date()) };
        }
        return {
          queued: chronicleReplay.queueSegments({ limit, agentGroupId: group, segmentKey: segment }, new Date()),
        };
      },
    });
    api.registerCliCommand({
      name: 'wiki-backfill-status',
      description: 'The wiki backfill ledger: counts by status and the newest segments [--limit <N>].',
      access: 'hidden',
      parseArgs: (raw) => ({ limit: raw.limit === undefined ? 20 : Number(raw.limit) || 20 }),
      handler: async (args, ctx) => {
        operatorOnly(ctx.caller);
        return backfill.status((args as { limit: number }).limit);
      },
    });

    const operator = (caller: string) => {
      if (caller !== 'host') throw new Error('Only the operator can manage the wiki ingest from Lody');
    };
    api.registerCliCommand({
      name: 'wiki-ingest-issue-token',
      description:
        'Issue the token Lody hands conversations in with [--label <text>]. Any earlier Lody token is revoked; ' +
        'the secret is shown once.',
      access: 'hidden',
      parseArgs: (raw) => ({ label: typeof raw.label === 'string' ? raw.label : undefined }),
      handler: async (args, ctx) => {
        operator(ctx.caller);
        return issueToken(wikiDb(), { label: (args as { label?: string }).label, actor: 'operator' }, new Date());
      },
    });
    api.registerCliCommand({
      name: 'wiki-ingest-revoke-token',
      description: 'Revoke a Lody token at once: --id <token id>.',
      access: 'hidden',
      parseArgs: (raw) => ({ id: typeof raw.id === 'string' ? raw.id : '' }),
      handler: async (args, ctx) => {
        operator(ctx.caller);
        const { id } = args as { id: string };
        if (!id) throw new Error('--id <token id> is required; list tokens with wiki-ingest tokens');
        return { token: revokeToken(wikiDb(), id, 'operator', new Date()) };
      },
    });
    api.registerCliCommand({
      name: 'wiki-ingest-tokens',
      description: 'The Lody tokens, newest first, without their secrets.',
      access: 'hidden',
      parseArgs: () => ({}),
      handler: async (_args, ctx) => {
        operator(ctx.caller);
        return { tokens: listTokens(wikiDb()) };
      },
    });
    api.registerCliCommand({
      name: 'wiki-ingest-list',
      description: 'Conversations handed in from Lody, newest first, with the request and the pages [--limit <N>].',
      access: 'hidden',
      parseArgs: (raw) => ({ limit: raw.limit === undefined ? 20 : Number(raw.limit) || 20 }),
      handler: async (args, ctx) => {
        operator(ctx.caller);
        return { ingests: listIngests(wikiDb(), (args as { limit: number }).limit) };
      },
    });
    api.registerCliCommand({
      name: 'wiki-ingest-chronicle',
      description:
        'Queue finished Lody ingests for a chronicle run, which reads the snapshot once more only to hand its turns ' +
        'about people and events to Chronicle and writes no page: --limit <N> or --ingest <ingest id>; with --rerun, ' +
        'run done chronicle runs again: --rerun --ingest <ingest id>[,<ingest id>…]. The hand-off switch must not ' +
        'be off; runs go one at a time.',
      access: 'hidden',
      parseArgs: (raw) => ({
        limit: Number(raw.limit),
        ingest: typeof raw.ingest === 'string' && raw.ingest ? raw.ingest : undefined,
        rerun: raw.rerun === true || raw.rerun === 'true',
      }),
      handler: async (args, ctx) => {
        operator(ctx.caller);
        const { limit, ingest, rerun } = args as { limit: number; ingest?: string; rerun: boolean };
        if (rerun) return { queued: chronicleReplay.rerun({ source: 'ingest', ids: idList(ingest) }, new Date()) };
        return { queued: chronicleReplay.queueIngests({ limit, ingestId: ingest }, new Date()) };
      },
    });
    api.registerCliCommand({
      name: 'wiki-ingest-undo',
      description:
        'Undo one finished ingest: --ingest <ingest id>. Its sections go back, the pages it created are deleted ' +
        'and its questions removed; sections changed since are kept and named.',
      access: 'hidden',
      parseArgs: (raw) => ({ ingest: typeof raw.ingest === 'string' ? raw.ingest : '' }),
      handler: async (args, ctx) => {
        operator(ctx.caller);
        const { ingest } = args as { ingest: string };
        if (!ingest) throw new Error('--ingest <ingest id> is required; list them with wiki-ingest list');
        return external.revert(ingest, 'operator', new Date());
      },
    });

    const operatorHandoff = (caller: string) => {
      if (caller !== 'host') throw new Error('Only the operator can release or drop turns handed to Chronicle');
    };
    const keyList = (raw: unknown) =>
      typeof raw === 'string'
        ? raw
            .split(',')
            .map((key) => key.trim())
            .filter(Boolean)
        : [];
    api.registerCliCommand({
      name: 'wiki-chronicle-list',
      description:
        'Turns page-writing tasks handed to Chronicle, with the words, the note and where they come from ' +
        '[--status held|released|written|dropped|revoked] [--limit <N>]. Held ones oldest first.',
      access: 'hidden',
      parseArgs: (raw) => ({
        status: typeof raw.status === 'string' && raw.status ? raw.status : undefined,
        limit: raw.limit === undefined ? 20 : Number(raw.limit) || 20,
      }),
      handler: async (args, ctx) => {
        operatorHandoff(ctx.caller);
        const { status, limit } = args as { status?: string; limit: number };
        return { mode: handoffMode(), ...listHandoffs(wikiDb(), { status, limit }) };
      },
    });
    api.registerCliCommand({
      name: 'wiki-chronicle-release',
      description:
        'Release held turns so Chronicle writes them as fragments on its next pass: --key <source key>[,<key>…] ' +
        'or --all for every held turn.',
      access: 'hidden',
      parseArgs: (raw) => ({ keys: keyList(raw.key), all: raw.all === true || raw.all === 'true' }),
      handler: async (args, ctx) => {
        operatorHandoff(ctx.caller);
        const { keys, all } = args as { keys: string[]; all: boolean };
        if (all && keys.length > 0) throw new Error('Give either --key or --all, not both');
        return releaseHandoffs(wikiDb(), { keys, all, actor: 'operator' }, new Date());
      },
    });
    api.registerCliCommand({
      name: 'wiki-chronicle-drop',
      description:
        'Drop held or released turns before Chronicle writes them: --key <source key>[,<key>…]. Written turns stay.',
      access: 'hidden',
      parseArgs: (raw) => ({ keys: keyList(raw.key) }),
      handler: async (args, ctx) => {
        operatorHandoff(ctx.caller);
        return dropHandoffs(wikiDb(), { keys: (args as { keys: string[] }).keys, actor: 'operator' }, new Date());
      },
    });

    api.registerBoardRoute(
      createWikiBoardRoute({ db: wikiDb, library: currentLibrary, suggestions, handoffMode, entities }),
    );

    api.contributePanel({
      id: 'wiki.nav',
      slot: 'nav.entry',
      component: 'wiki.nav-entry',
      titleKey: 'wiki.title',
      order: 90,
      route: { path: '/m/wiki' },
    });
    api.contributePanel({
      id: 'wiki.page',
      slot: 'page',
      component: 'wiki.page',
      titleKey: 'wiki.title',
      order: 90,
      route: { path: '/m/wiki', boardRoute: 'wiki' },
    });

    api.contributeInstructionFragment({
      name: WIKI_FRAGMENT_NAME,
      render: (group) => (isWikiGroup(group.id) ? WIKI_INSTRUCTIONS : null),
    });

    api.registerContainerService({
      name: 'wiki',
      pathPrefix: WIKI_PATH_PREFIX,
      urlEnv: 'NANOCLAW_HOST_WIKI_URL',
      bearerEnv: 'NANOCLAW_HOST_SERVICE_BEARER',
      agentGroupIds: () => [...wikiGroups().ids],
      matchesAgentGroup: isWikiGroup,
      createHandler: ({ resolveBearerIdentity }) =>
        createWikiServiceHandler({
          resolveBearerIdentity,
          db: wikiDb,
          library: currentLibrary,
          isWikiGroup,
          models: api.models,
          backfill,
          suggestions,
          external,
          chronicle: chronicleReplay,
          handoffMode,
          entities,
        }),
    });

    api.registerContainerService({
      name: 'wiki pages',
      pathPrefix: WIKI_PAGES_PATH_PREFIX,
      urlEnv: 'NANOCLAW_HOST_WIKI_PAGES_URL',
      bearerEnv: 'NANOCLAW_HOST_SERVICE_BEARER',
      agentGroupIds: () => WIKI_PAGE_READER_GROUP_IDS.filter(isPageReader),
      matchesAgentGroup: isPageReader,
      createHandler: ({ resolveBearerIdentity }) =>
        createWikiServiceHandler({
          resolveBearerIdentity,
          db: wikiDb,
          library: currentLibrary,
          isWikiGroup: isPageReader,
          readOnly: true,
          pathPrefix: WIKI_PAGES_PATH_PREFIX,
          models: api.models,
        }),
    });
  },
});
