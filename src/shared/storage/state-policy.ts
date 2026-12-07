export type StateRootName = 'state' | 'cache' | 'workspace' | 'config';

export type CleanupExecutor =
  'rebuildable-cleanup' | 'state-archive' | 'storage-retire' | 'credential-revocation' | 'expiry' | 'retain';

export interface StateCategory {
  id: string;
  location: string;
  root: StateRootName;
  owner: string;
  rebuildable: boolean;
  activeUseDetection: string;
  backupMethod: string;
  cleanup: CleanupExecutor;
  rationale: string;
}

export const STATE_CATEGORIES: readonly StateCategory[] = Object.freeze([
  {
    id: 'session-transcripts',
    location: 'v2-sessions/<group>/<session>/sessions/',
    root: 'state',
    owner: 'session-runtime',
    rebuildable: false,
    activeUseDetection: 'session row status, plus any container mounting the session directory',
    backupMethod: 'independent byte backup before any release',
    cleanup: 'state-archive',
    rationale: 'the only record of what the agent did; archiving is copy-then-release, never delete',
  },
  {
    id: 'session-databases',
    location: 'v2-sessions/<group>/<session>/{inbound,outbound}.db and provider *.sqlite',
    root: 'state',
    owner: 'session-runtime',
    rebuildable: false,
    activeUseDetection: 'open handles held by the host sweep and by a live container',
    backupMethod: 'independent byte backup plus PRAGMA quick_check',
    cleanup: 'state-archive',
    rationale: 'message history and provider state; excluded from automatic deletion by the plan',
  },
  {
    id: 'provider-diagnostic-logs',
    location: 'v2-sessions/<group>/<session>/codex/logs_<n>.sqlite{,-wal,-shm}',
    root: 'state',
    owner: 'provider-adapters',
    rebuildable: false,
    activeUseDetection: 'an open handle from a live container using that session home',
    backupMethod: 'none — diagnostics, not records',
    cleanup: 'expiry',
    rationale:
      'the largest consumer measured after the plugin cache was reclaimed. Not rebuildable, but not history either: it is the provider’s own diagnostic log, so it expires on age rather than being archived. The oversized write-ahead logs beside it are abandoned sessions that were never cleanly closed',
  },
  {
    id: 'provider-plugin-cache',
    location: 'v2-sessions/<group>/<session>/codex/{plugins,.tmp,tmp,cache}/ and models_cache.json',
    root: 'cache',
    owner: 'provider-adapters',
    rebuildable: true,
    activeUseDetection: 'the session directory appears in a live bind mount for this installation',
    backupMethod: 'none required — regenerated from the marketplace on demand',
    cleanup: 'rebuildable-cleanup',
    rationale:
      'the 28.5 GB incident. Reclaimed 2026-08-12 via scripts/reclaim-codex-cache.ts after the generator was turned off in src/shared/providers/codex.ts',
  },
  {
    id: 'provider-skills',
    location: 'v2-sessions/<group>/<session>/codex/skills/',
    root: 'cache',
    owner: 'provider-adapters',
    rebuildable: true,
    activeUseDetection: 'the session directory appears in a live bind mount for this installation',
    backupMethod: 'none required — reinstalled from the skill source',
    cleanup: 'rebuildable-cleanup',
    rationale:
      'the same per-session duplication as the plugin cache. Rebuildable only where every skill resolves to a named source; a locally authored skill with no source is authoritative state and must fail the rebuild probe rather than be deleted as cache',
  },
  {
    id: 'session-credentials',
    location: 'codex-auth/auth.json (read and refreshed only by the Host credential proxy)',
    root: 'state',
    owner: 'provider-adapters',
    rebuildable: false,
    activeUseDetection: 'any spawn of the owning session',
    backupMethod: 'none — must not enter product backups',
    cleanup: 'credential-revocation',
    rationale:
      'a live OAuth token. Copying it into a backup spreads the credential; deleting it as cache silently breaks resume, which is how qa_agent’s 401 was nearly misdiagnosed as a code defect',
  },
  {
    id: 'session-runtime-scratch',
    location: 'v2-sessions/<group>/<session>/{outbox,extra,*-pending,container.json,...}',
    root: 'state',
    owner: 'session-runtime',
    rebuildable: false,
    activeUseDetection: 'the owning session is not terminal',
    backupMethod: 'follows the owning session',
    cleanup: 'state-archive',
    rationale:
      'the catch-all for a session’s own working files, and deliberately NOT rebuildable: the pending queues hold messages the host has accepted but not yet delivered, so treating this shape as scratch would drop user-visible work',
  },
  {
    id: 'installation-config',
    location: '~/.nanoclaw/config/',
    root: 'config',
    owner: 'storage-roots',
    rebuildable: false,
    activeUseDetection: 'read on every wake that consults curation rules',
    backupMethod: 'independent byte backup; its history is in config.git',
    cleanup: 'retain',
    rationale:
      'operator-authored configuration Stage 6 moved out of the checkout. Seeded once from a template and never overwritten, so the template is not a recovery source: the edits are the value',
  },
  {
    id: 'host-control-state',
    location: 'data/{install-id,*.lock,*.sock,*.pid,runtime-now.json,started-containers.json,env/,migrations/,...}',
    root: 'state',
    owner: 'host-runtime',
    rebuildable: false,
    activeUseDetection: 'the running host holds the locks and sockets open',
    backupMethod: 'pnpm workflow backup',
    cleanup: 'retain',
    rationale:
      'kilobytes that decide identity and liveness: install-id is what container labels are matched against, and telegram-pairings.json is who is allowed to talk to this installation. Size is not the reason it has a row — a category small enough to be invisible is exactly the one a size-ordered cleanup sweeps up as rounding error',
  },
  {
    id: 'integration-credentials',
    location: 'data/x-auth.json, data/wechat/auth.json, data/agently-cli/{master.key,bootstrap_token.enc,config.json}',
    root: 'state',
    owner: 'host-runtime',
    rebuildable: false,
    activeUseDetection: 'any channel or tool that authenticates with the corresponding service',
    backupMethod: 'none — must not enter product backups',
    cleanup: 'credential-revocation',
    rationale:
      'live secrets sitting beside ordinary host files. Split from host-control-state precisely because they differ from it only by filename, and a category whose backup rule is "include everything here" would copy a master key into every archive',
  },
  {
    id: 'central-databases',
    location: 'data/*.db{,-wal,-shm}',
    root: 'state',
    owner: 'central-db-connection',
    rebuildable: false,
    activeUseDetection: 'the running host holds them open',
    backupMethod: 'pnpm workflow backup, plus PRAGMA quick_check',
    cleanup: 'retain',
    rationale: 'groups, sessions, messages, feeds and runtime events — the installation itself',
  },
  {
    id: 'central-backups',
    location: 'data/backups/',
    root: 'state',
    owner: 'central-db-connection',
    rebuildable: false,
    activeUseDetection: 'never mounted; read only during a restore',
    backupMethod: 'is the backup',
    cleanup: 'expiry',
    rationale:
      'the recovery point set. Expiry keeps the newest generations and is the one category where deleting the WRONG side — the live database — is unrecoverable, so its executor never resolves a path outside data/backups/',
  },
  {
    id: 'chronicle-store',
    location: 'data/chronicle/',
    root: 'state',
    owner: 'chronicle-host',
    rebuildable: false,
    activeUseDetection: 'Chronicle read and facet queries',
    backupMethod:
      'pnpm workflow backup (chronicle.db only, page snapshot); other files need an independent byte backup',
    cleanup: 'retain',
    rationale: 'the durable record Chronicle serves; retention is its purpose',
  },
  {
    id: 'migration-artifacts',
    location: 'data/storage-migration/manifest-<hash>.json and copy receipts',
    root: 'state',
    owner: 'storage-roots',
    rebuildable: true,
    activeUseDetection: 'read while a storage migration or its verification is running',
    backupMethod: 'none — regenerated by re-running the inventory',
    cleanup: 'rebuildable-cleanup',
    rationale:
      'the migration inventory writes its own manifest under data/, then inventories it on the next run. The allowlist caught exactly that on the first copy attempt. Rebuildable in the strict sense: re-running storage-migrate regenerates it from the same source tree, and the content-addressed name makes a stale one harmless',
  },
  {
    id: 'stale-artifacts',
    location: 'data/*.bak, data/*.bak-<date>, one-off validation copies',
    root: 'state',
    owner: 'central-db-connection',
    rebuildable: false,
    activeUseDetection: 'none — nothing opens them',
    backupMethod: 'none',
    cleanup: 'storage-retire',
    rationale:
      'hand-made copies from past incidents, dated 2026-05-05 and 2026-05-09. Named as its own category rather than folded into backups because nothing produces or prunes them: they are permanent until an operator retires them, which is the definition of unmeasured storage this stage exists to end',
  },
  {
    id: 'group-workspace',
    location: 'groups/<folder>/',
    root: 'workspace',
    owner: 'group-config',
    rebuildable: false,
    activeUseDetection: 'mounted read-write at /workspace/agent for every spawn of the group',
    backupMethod: 'independent byte backup',
    cleanup: 'retain',
    rationale: 'the agent’s own project and research files; the plan keeps this persistent and writable',
  },
  {
    id: 'instruction-history',
    location: 'config.git',
    root: 'config',
    owner: 'config-history',
    rebuildable: false,
    activeUseDetection: 'never mounted; written only by the host',
    backupMethod: 'encrypted export; must not enter product backups',
    cleanup: 'retain',
    rationale: 'the recovery path for 103 instruction files; retention is the entire point',
  },
  {
    id: 'runtime-logs',
    location: 'logs/',
    root: 'state',
    owner: 'shared-log',
    rebuildable: false,
    activeUseDetection: 'the live host holds the current file open',
    backupMethod: 'none — diagnostics, not records',
    cleanup: 'expiry',
    rationale: 'diagnostics age out; they are evidence for a window, not history',
  },
  {
    id: 'transient-run-sessions',
    location: 'v2-sessions/{chronicle_auditor,chronicle_adjudicator}/<session>/ for rows with thread_id auditor:*',
    root: 'state',
    owner: 'session-runtime',
    rebuildable: false,
    activeUseDetection: 'session row status, terminal inbound rows, delivered outbound rows and the live container map',
    backupMethod: 'none — run results live in the Chronicle database, the directory is debugging evidence only',
    cleanup: 'expiry',
    rationale:
      'owner ruled Chronicle batch runs transient on 2026-09-17: closed when finished, directory expires after 7 days by host-sweep',
  },
  {
    id: 'check-run-transcript-archive',
    location: 'transcript-archive/<group>/<session>/',
    root: 'state',
    owner: 'runtime-board-core',
    rebuildable: false,
    activeUseDetection:
      'written once by host-sweep before a transient run session directory is deleted; read by the check run page',
    backupMethod: 'independent byte backup: the only copy of a reclaimed check run model conversation',
    cleanup: 'retain',
    rationale:
      'the model conversations of Chronicle check runs (compressed Codex rollouts and Claude session files, with a checksum manifest) outlive the 7-day session directory so a verdict stays traceable; about 0.6 MB per session, and no other cleanup may delete it',
  },
  {
    id: 'browser-profile',
    location: 'x-browser-profile/',
    root: 'state',
    owner: 'feeds',
    rebuildable: false,
    activeUseDetection: 'a running Playwright context',
    backupMethod: 'none — contains live authentication material',
    cleanup: 'credential-revocation',
    rationale:
      'private auth state. Deleting it as cache silently logs the account out; retirement means revoking, then removing',
  },
]);

export interface StateCategoryUsage {
  category: StateCategory;
  bytes: number;
  entries: number;
}

export function automaticallyCleanableCategories(): StateCategory[] {
  return STATE_CATEGORIES.filter((c) => c.cleanup === 'rebuildable-cleanup' && c.rebuildable);
}

export function classifyStateCategory(id: string): StateCategory {
  const found = STATE_CATEGORIES.find((c) => c.id === id);
  if (!found) throw new Error(`Unknown state category: ${id}`);
  return found;
}
