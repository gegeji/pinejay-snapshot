import path from 'node:path';

import type { HostExtensionEvent } from '../../shared/contracts/host-extension.js';
import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import type { HostInstall } from '../../shared/contracts/host-install.js';
import { log } from '../../shared/log.js';
import { readAllEudicWords } from '../eudic/store.js';
import { runWordDaily, type RunWordDailyDeps, type WordDailyHost } from './digest.js';
import { readWordDailyHour, readWordDailySettings } from './settings.js';
import { batchExists, importLegacyPushHistory } from './store.js';
import { zonedDateHour } from './time.js';
import { createWordbankContainerConfig } from './wordbank-mount.js';
import type { WordPool } from './sample.js';
import { createWordbankBoardRoute, readAllWordbankPhrases } from './wordbank.js';
import { wordbankGroupsFrom } from './wordbank-groups.js';
import { WORDBANK_FRAGMENT_NAME, WORDBANK_INSTRUCTIONS } from './wordbank-instructions.js';
import { createWordbankServiceHandler, WORDBANK_PATH_PREFIX } from './wordbank-service.js';
import { createWriteQueue } from './wordbank-store.js';
import { readIds, recheckEntries } from './wordbank-recheck.js';
import { createWordbankBackfill, WORDBANK_BACKFILL_AGENT, wordbankBackfillSettingsFrom } from './wordbank-backfill.js';
import { getDb } from '../../shared/db/connection.js';
import { wikiDb } from '../wiki/db.js';
import { Library } from '../wiki/library.js';
import { WORD_DAILY_EVENT_KINDS } from './event-kinds.js';

export const WORD_DAILY_WATCHDOG_MS = 5 * 60 * 1000;

export interface WordDailyJobDeps {
  settings: (key: string) => string | undefined;
  host: WordDailyHost;
  recordEvent: (event: HostExtensionEvent) => void;
  tatoebaCachePath: () => string;
  legacyTatoebaCachePath: () => string | undefined;
  loadPool: () => WordPool;
  timezone: string;
  run?: (deps: RunWordDailyDeps) => ReturnType<typeof runWordDaily>;
}

export function createWordDailyJob(deps: WordDailyJobDeps) {
  let unavailableOn: string | null = null;
  const run = deps.run ?? runWordDaily;
  return ({ now, rehearsal }: { now: Date; rehearsal?: boolean }): Promise<void> | undefined => {
    if (rehearsal) return undefined;
    const { date, hour } = zonedDateHour(now, deps.timezone);
    if (hour < readWordDailyHour(deps.settings)) return undefined;
    if (unavailableOn === date || batchExists(date)) return undefined;
    return run({
      now,
      date,
      settings: readWordDailySettings(deps.settings),
      host: deps.host,
      recordEvent: deps.recordEvent,
      tatoebaCachePath: deps.tatoebaCachePath(),
      legacyTatoebaCachePath: deps.legacyTatoebaCachePath(),
      loadPool: deps.loadPool,
    }).then((result) => {
      if (result.status === 'target-unavailable') unavailableOn = date;
    });
  };
}

export function wordbankPath(install: Pick<HostInstall, 'knowledgeBasePath'>): string {
  const base = install.knowledgeBasePath();
  if (!base) return '';
  return path.join(base, 'language', 'wordbank');
}

export const wordDailyHostExtension = defineHostExtension({
  id: 'word-daily',
  capabilities: ['agent', 'messages', 'models', 'sessions'],
  setup(api) {
    api.registerEventKinds(WORD_DAILY_EVENT_KINDS);
    const getWordbankPath = (): string => wordbankPath(api.install);
    const wordbankFile = (name: string): string | undefined => {
      const root = getWordbankPath();
      return root ? path.join(root, name) : undefined;
    };
    api.contributeContainerConfig(createWordbankContainerConfig(getWordbankPath));
    api.registerService({
      name: 'word-daily push history import',
      phase: 'prepare',
      failure: 'degrade',
      start() {
        const file = wordbankFile('push-history.json');
        if (!file) return;
        const result = importLegacyPushHistory(file);
        if (result.status === 'imported') log.info('word-daily: imported legacy push history', { file, ...result });
        else if (result.reason === 'unreadable')
          log.warn('word-daily: legacy push history unreadable, not imported', { file });
      },
    });

    api.registerSweepJob({
      name: 'word-daily-digest',
      failureLabel: 'word-daily task tick failed',
      watchdogMs: WORD_DAILY_WATCHDOG_MS,
      run: createWordDailyJob({
        settings: (key) => api.settings.get(key),
        timezone: api.install.timezone,
        host: { messages: api.messages, sessions: api.sessions },
        recordEvent: (event) => {
          api.events.record({}, event);
        },
        tatoebaCachePath: () => path.join(api.install.storageRoots().cacheRoot, 'word-daily', 'tatoeba-cache.json'),
        legacyTatoebaCachePath: () => wordbankFile('tatoeba-cache.json'),
        loadPool: () => ({ phrases: readAllWordbankPhrases(getWordbankPath()), eudic: readAllEudicWords() }),
      }),
    });

    api.registerBoardRoute(createWordbankBoardRoute(getWordbankPath));

    const wordbankGroups = wordbankGroupsFrom(api.settings);
    const isWordbankGroup = (agentGroupId: string) => wordbankGroups().has(agentGroupId);
    let library: { db: ReturnType<typeof wikiDb>; library: Library } | null = null;
    const currentLibrary = (): Library | null => {
      let db: ReturnType<typeof wikiDb>;
      try {
        db = wikiDb();
        // eslint-disable-next-line no-catch-all/no-catch-all
      } catch {
        return null;
      }
      if (library?.db !== db) {
        library = { db, library: new Library(db, () => path.join(api.install.knowledgeBasePath(), 'epub')) };
      }
      return library.library;
    };
    const queue = createWriteQueue();
    const backfillSettings = wordbankBackfillSettingsFrom(api.settings);
    const backfill = createWordbankBackfill({
      db: getDb,
      settings: backfillSettings,
      inScope: isWordbankGroup,
      timezone: () => api.install.timezone,
      agent: api.agent,
      query: api.sessions.query,
    });
    const servedBackfillAgent = () => (backfillSettings().on ? [WORDBANK_BACKFILL_AGENT] : []);

    api.registerSweepJob({
      name: 'wordbank backfill',
      failureLabel: 'Wordbank backfill tick failed',
      run: ({ now, rehearsal }) => (rehearsal ? undefined : backfill.tick(now)),
    });

    const operatorOnly = (caller: string) => {
      if (caller !== 'host') throw new Error('Only the operator can run the wordbank backfill commands');
    };
    api.registerCliCommand({
      name: 'wordbank-backfill-run',
      description:
        'Queue the next N earlier discussion segments for the phrase backfill: --limit <N> [--group <agent group id>]. ' +
        'The switch NANOCLAW_WORDBANK_BACKFILL must be on; tasks run one at a time.',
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
      name: 'wordbank-backfill-recheck',
      description:
        'Judge removed wordbank entries again with the current discussion check: --ids-file <file> (one id per ' +
        'line, or a JSON array) --backup <entries.jsonl backup> [--restore]. Prints each verdict; with --restore ' +
        'the entries judged discussed are appended back unchanged and the derived files rebuilt.',
      access: 'hidden',
      parseArgs: (raw) => ({
        idsFile: [raw.ids_file, raw['ids-file'], raw.idsFile].find((value) => typeof value === 'string') ?? '',
        backup: typeof raw.backup === 'string' ? raw.backup : '',
        restore: raw.restore === true || raw.restore === 'true' || raw.restore === '1',
      }),
      handler: async (args, ctx) => {
        operatorOnly(ctx.caller);
        const { idsFile, backup, restore } = args as { idsFile: string; backup: string; restore: boolean };
        if (!idsFile || !backup) throw new Error('--ids-file <file> and --backup <entries.jsonl backup> are required');
        return recheckEntries(
          { models: api.models, root: getWordbankPath, queue },
          { ids: readIds(idsFile), backupFile: backup, restore },
        );
      },
    });
    api.registerCliCommand({
      name: 'wordbank-backfill-status',
      description: 'The phrase backfill ledger: the cutoff, counts by status and the newest segments [--limit <N>].',
      access: 'hidden',
      parseArgs: (raw) => ({ limit: raw.limit === undefined ? 20 : Number(raw.limit) || 20 }),
      handler: async (args, ctx) => {
        operatorOnly(ctx.caller);
        return backfill.status((args as { limit: number }).limit);
      },
    });

    api.contributeInstructionFragment({
      name: WORDBANK_FRAGMENT_NAME,
      render: (group) => (isWordbankGroup(group.id) ? WORDBANK_INSTRUCTIONS : null),
    });

    api.registerContainerService({
      name: 'wordbank',
      pathPrefix: WORDBANK_PATH_PREFIX,
      urlEnv: 'NANOCLAW_HOST_WORDBANK_URL',
      bearerEnv: 'NANOCLAW_HOST_SERVICE_BEARER',
      agentGroupIds: () => [...wordbankGroups().ids, ...servedBackfillAgent()],
      matchesAgentGroup: (agentGroupId) =>
        isWordbankGroup(agentGroupId) || servedBackfillAgent().includes(agentGroupId),
      createHandler: ({ resolveBearerIdentity }) =>
        createWordbankServiceHandler({
          resolveBearerIdentity,
          isWordbankGroup,
          root: getWordbankPath,
          library: currentLibrary,
          models: api.models,
          queue,
          backfill,
        }),
    });
  },
});
