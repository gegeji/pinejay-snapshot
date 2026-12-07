import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseProductFailure, type ProductFailure } from '../../shared/i18n/product-errors.js';
import { installDataDir, servesDeclaredInstall } from '../../shared/storage/install-paths.js';
import { testRunner } from '../../shared/storage/test-guard.js';
import {
  ACCESS_TOKEN_ENV,
  ACCESS_TOKEN_FILE,
  classifyHttpsAttempt,
  postWorkRpc,
  postWorkRpcAsync,
  type HttpsPost,
  type HttpsPostAsync,
} from './authority-https.js';
import {
  changedFields,
  executionPage,
  executionView,
  findItems,
  historyEntry,
  historyPage,
  itemPart,
  taskView,
  verificationStats,
  type FindFilter,
  type StatsExecution,
  type HistoryRow,
  type ItemPart,
} from './agent-views.js';
import {
  appendEvent,
  checkIn as checkInDesk,
  DESK_TABLES_KEY,
  deskForStart,
  ensureDeskTables,
  listDesks,
  localMachineName,
  officeView,
  readEvents,
  updateDesk as changeDesk,
  validMachine,
  type DeskChange,
  type OfficeView,
  type WorkDesk,
  type WorkEvent,
} from './desks.js';
import { buildGroupedView, type GroupedView } from './groups.js';
import {
  foldRows,
  historyRow,
  isDiffRow,
  materialize,
  type HistoryMeta,
  type MaterializedRow,
  type StoredHistoryRow,
} from './history-diff.js';
import { buildMainlineView, byMainlineRank, mainlineRanks, startedItems } from './mainlines.js';
import {
  childrenIndex,
  depthOf,
  descendantsOf,
  isClosedStatus,
  parentProblem,
  rootMainline,
  storedParent,
  type TreeNode,
} from './tree.js';
import {
  conditionsFrom,
  decisive,
  delegatedRecord,
  deriveStatus,
  fromLegacy,
  isApproved,
  isDue,
  isLegacyItem,
  isTerminal,
  openConditions,
  pendingCode,
  reopenCodeConditions,
  rewrittenRevision,
  validUserConditionWording,
  type LegacyFlag,
  type MigrationDecisions,
} from './conditions.js';
import {
  itemKinds,
  pauseKinds,
  withdrawalKinds,
  itemScopes,
  itemStatuses,
  terminalStatuses,
  reviewVerdicts,
  type AcceptanceCondition,
  type ExecutionCorrection,
  type ExecutionReport,
  type IssuedSession,
  type ItemKind,
  type ItemStatus,
  type MainlineView,
  type NewWorkItem,
  type RevisionRewrite,
  type WorkExecution,
  type WorkItem,
  type WorkItemReviewBasis,
  type WorkItemApproval,
  type WorkItemClassification,
  type WorkItemDetail,
  type WorkItemReview,
  type WorkItemDesign,
  type WorkItemPause,
  type WithdrawalKind,
} from './types.js';

export { rewrittenRevision } from './conditions.js';

function required(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`);
}
function strings(value: unknown, name: string, nonempty = false): asserts value is string[] {
  if (!Array.isArray(value) || (nonempty && !value.length) || value.some((v) => typeof v !== 'string' || !v.trim()))
    throw new Error(`${name} must contain nonempty strings`);
}
function revision(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) throw new Error('A full commit SHA is required');
}
const now = () => new Date().toISOString();
export const MODULE_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const itemChangeListeners = new Set<(file: string) => void>();
export function onWorkItemsChanged(listener: (file: string) => void): () => void {
  itemChangeListeners.add(listener);
  return () => {
    itemChangeListeners.delete(listener);
  };
}
const reviewedStatuses: ItemStatus[] = ['awaiting-verification', 'awaiting-integration', 'follow-up'];
const VERIFICATION_ROUNDS = 2;
export const VERIFICATION_LIMIT_REASON = '两轮验收未通过，等用户重新定范围';
const CONDITION_MODEL_KEY = 'condition-model';
const PARENT_TREE_KEY = 'parent-tree';
const HISTORY_COMPACTION_KEY = 'history-compaction';
const AUTHORITY_METADATA_KEY = 'work-authority';
const AUTHORITY_RECEIPT_PREFIX = 'work-authority-bind:';
const AUTHORITY_BACKUP_MARKER = '.authority-backup-';
const AUTHORITY_FREEZE_MESSAGE =
  'Development registry moved to its remote authority; run the updated canonical workflow entry from the same worktree.';

export interface WorkAuthorityConfig {
  version: 1;
  sshTarget: string;
  codeRoot: string;
  sudoUser?: string;
  node: string;
  https?: { url: string };
}

export interface WorkAuthorityClientConfig {
  version: 1;
  https: { url: string };
}

export const WORK_AUTHORITY_CLIENT_FILE = 'work-authority.json';

export interface WorkStoreSnapshot {
  version: 1;
  metadata: Array<{ key: string; value: string }>;
  items: Array<{ id: string; payload: string }>;
  history: Array<{ itemId: string; payload: string }>;
  executions: Array<{ id: string; itemId: string; status: string; payload: string }>;
  sessions: Array<{ id: string; payload: string }>;
}

export interface WorkItemFilter {
  open?: boolean;
  status?: ItemStatus;
  kind?: ItemKind;
}

export interface WorkExecutionFilter {
  id?: string;
  itemId?: string;
  topic?: string;
  status?: WorkExecution['status'];
  role?: WorkExecution['role'];
}

export type WorkItemSummary = Pick<WorkItem, 'id' | 'title' | 'kind' | 'status'>;

export interface HistoryCompaction {
  items: number;
  rows: number;
  rewritten: number;
  bytesBefore: number;
  bytesAfter: number;
  exact: boolean;
  mismatches: string[];
  executions: {
    withSnapshot: number;
    matched: number;
    unmatched: number;
    bytesBefore: number;
    bytesAfter: number;
  };
}

export interface PendingReport {
  execution: WorkExecution;
  item: WorkItem | null;
}

export interface ArchiveOutcome {
  id: string;
  reference: string | null;
  error: string | null;
  failure?: ProductFailure;
}

export type WorkStoreRpcRequest =
  | { operation: 'query'; method: WorkStoreQuery; args: unknown[] }
  | { operation: 'invoke'; method: WorkStoreMutation; args: unknown[]; readonly: boolean }
  | { operation: 'merge'; snapshot: WorkStoreSnapshot; bindingId: string };

export type WorkStoreRpcResponse =
  | { operation: 'query'; result: unknown }
  | { operation: 'invoke'; result: unknown }
  | { operation: 'merge'; snapshot: WorkStoreSnapshot; backupPath: string; repeated: boolean; databasePath: string };

export type WorkAuthorityTransport = (request: WorkStoreRpcRequest) => WorkStoreRpcResponse;

type WorkStoreQueryRequest = Extract<WorkStoreRpcRequest, { operation: 'query' }>;
export type WorkAuthorityQueryTransport = (request: WorkStoreQueryRequest) => Promise<WorkStoreRpcResponse>;

export type WorkStoreRpcOutcome = 'rejected' | 'unknown';

export class WorkStoreRpcError extends Error {
  constructor(
    message: string,
    readonly outcome: WorkStoreRpcOutcome,
  ) {
    super(message);
    this.name = 'WorkStoreRpcError';
  }
}

class AuthorityTransportError extends Error {
  constructor(
    message: string,
    readonly outcome: WorkStoreRpcOutcome,
  ) {
    super(message);
    this.name = 'AuthorityTransportError';
  }
}

type WorkStoreMutation =
  | 'recordSession'
  | 'markMigrated'
  | 'create'
  | 'importItem'
  | 'amend'
  | 'design'
  | 'setVerificationTarget'
  | 'rewriteRevisions'
  | 'pause'
  | 'unpause'
  | 'recordCondition'
  | 'confirmDelegated'
  | 'relabelUserCondition'
  | 'waiveDelegated'
  | 'unrecordDelegated'
  | 'transferCondition'
  | 'absorb'
  | 'migrateConditions'
  | 'transition'
  | 'claim'
  | 'finish'
  | 'complete'
  | 'recoverExpired'
  | 'extendExecution'
  | 'retractExecution'
  | 'correctExecution'
  | 'markArchives'
  | 'declareMainline'
  | 'rankMainline'
  | 'assignMainline'
  | 'setParent'
  | 'closeParent'
  | 'migrateParents'
  | 'revertParentMigration'
  | 'classify'
  | 'compactHistory'
  | 'checkIn'
  | 'updateDesk';

type WorkStoreQuery =
  | 'list'
  | 'approvals'
  | 'summaries'
  | 'get'
  | 'issuedSession'
  | 'isMigrated'
  | 'eligible'
  | 'executions'
  | 'pendingReports'
  | 'mainlines'
  | 'groups'
  | 'conditionMigration'
  | 'parentMigration'
  | 'features'
  | 'find'
  | 'view'
  | 'historyEntries'
  | 'historyEntry'
  | 'executionPage'
  | 'executionView'
  | 'historyCompaction'
  | 'stats'
  | 'desks'
  | 'office'
  | 'events';

const STORE_FEATURES = [
  'mainline',
  'web-approval',
  'classification',
  'conditions',
  'owner-authorization',
  'progressive-views',
  'history-diff',
  'delegated-conditions',
  'relabel-user-condition',
  'review-basis',
  'stages-v2',
  'patch-integration',
  'parent-tree',
  'desks',
] as const;
type StoreFeature = (typeof STORE_FEATURES)[number];

const QUERIES = new Set<WorkStoreQuery>([
  'list',
  'approvals',
  'summaries',
  'get',
  'issuedSession',
  'isMigrated',
  'eligible',
  'executions',
  'pendingReports',
  'mainlines',
  'groups',
  'conditionMigration',
  'parentMigration',
  'features',
  'find',
  'view',
  'historyEntries',
  'historyEntry',
  'executionPage',
  'executionView',
  'historyCompaction',
  'stats',
  'desks',
  'office',
  'events',
]);

const MUTATIONS = new Set<WorkStoreMutation>([
  'recordSession',
  'markMigrated',
  'create',
  'importItem',
  'amend',
  'design',
  'setVerificationTarget',
  'rewriteRevisions',
  'pause',
  'unpause',
  'recordCondition',
  'confirmDelegated',
  'relabelUserCondition',
  'waiveDelegated',
  'unrecordDelegated',
  'transferCondition',
  'absorb',
  'migrateConditions',
  'transition',
  'claim',
  'finish',
  'complete',
  'recoverExpired',
  'extendExecution',
  'retractExecution',
  'correctExecution',
  'markArchives',
  'declareMainline',
  'rankMainline',
  'assignMainline',
  'setParent',
  'closeParent',
  'migrateParents',
  'revertParentMigration',
  'classify',
  'compactHistory',
  'checkIn',
  'updateDesk',
]);

const PENDING_APPROVAL = "json_extract(payload, '$.approval.status') = 'pending'";
const INTEGRATION_CANDIDATE = `(json_extract(payload, '$.kind') = 'mainline' AND (
  json_extract(payload, '$.status') = 'awaiting-integration' OR json_extract(payload, '$.blockedFrom') = 'awaiting-integration'
)) OR (
  json_extract(payload, '$.revision') IS NOT NULL
  AND COALESCE(json_extract(payload, '$.integratedRevision'), '') = ''
  AND COALESCE(json_extract(payload, '$.status'), '') NOT IN (${terminalStatuses.map((status) => `'${status}'`).join(', ')})
)`;

function byPriority(a: WorkItem, b: WorkItem): number {
  return b.priority - a.priority || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

const STORE_SCHEMA = `CREATE TABLE IF NOT EXISTS work_items (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS work_items_pending_approval ON work_items(id) WHERE ${PENDING_APPROVAL};
  CREATE INDEX IF NOT EXISTS work_items_integration_candidate ON work_items(id) WHERE ${INTEGRATION_CANDIDATE};
  CREATE TABLE IF NOT EXISTS work_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS work_history (item_id TEXT NOT NULL, payload TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS work_executions (id TEXT PRIMARY KEY, item_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS one_running_execution ON work_executions(item_id) WHERE status = 'running';
  CREATE INDEX IF NOT EXISTS work_executions_item ON work_executions(item_id);
  CREATE TABLE IF NOT EXISTS work_sessions (id TEXT PRIMARY KEY, payload TEXT NOT NULL);`;

function initializeDatabase(db: Database.Database): void {
  db.pragma('busy_timeout = 5000');
  db.pragma('journal_mode = WAL');
  db.exec(STORE_SCHEMA);
}

function validateAuthorityConfig(value: unknown): WorkAuthorityConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Authority config must be an object');
  const config = value as Partial<WorkAuthorityConfig>;
  if (config.version !== 1) throw new Error('Unsupported work authority config version');
  if (typeof config.sshTarget !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/.test(config.sshTarget))
    throw new Error('sshTarget must be a host or user@host without SSH options');
  if (typeof config.codeRoot !== 'string' || !path.isAbsolute(config.codeRoot))
    throw new Error('codeRoot must be an absolute path');
  if (config.sudoUser !== undefined && !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(config.sudoUser))
    throw new Error('sudoUser is invalid');
  if (typeof config.node !== 'string' || !path.isAbsolute(config.node))
    throw new Error('node must be an absolute path');
  if (config.https !== undefined) validateHttpsUrl(config.https?.url);
  return config as WorkAuthorityConfig;
}

function validateHttpsUrl(raw: unknown): void {
  const url = typeof raw === 'string' && URL.canParse(raw) ? new URL(raw) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('https.url must be a plain https:// URL');
}

function validateClientConfig(value: unknown): WorkAuthorityClientConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Client config must be an object');
  const config = value as Partial<WorkAuthorityClientConfig>;
  if (config.version !== 1) throw new Error('Unsupported work authority client config version');
  const keys = Object.keys(config).sort().join(',');
  if (keys !== 'https,version') throw new Error('Client config holds only version and https');
  validateHttpsUrl(config.https?.url);
  return { version: 1, https: { url: config.https!.url } };
}

export function readWorkAuthorityClientConfig(file: string): WorkAuthorityClientConfig | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    return validateClientConfig(JSON.parse(text));
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function buildAuthorityRemoteCommand(configValue: WorkAuthorityConfig): string {
  const config = validateAuthorityConfig(configValue);
  const command = [
    shellQuote(config.node),
    '--import',
    'tsx',
    'scripts/workflow-guard.ts',
    'work-items',
    'rpc',
    '--json',
  ].join(' ');
  const inner = `cd ${shellQuote(config.codeRoot)} && exec ${command}`;
  return config.sudoUser
    ? `exec sudo -n -H -u ${shellQuote(config.sudoUser)} -- /bin/sh -c ${shellQuote(inner)}`
    : inner;
}

function parseRpcEnvelope(stdout: string): WorkStoreRpcResponse {
  const envelope = JSON.parse(stdout) as {
    ok?: boolean;
    result?: WorkStoreRpcResponse;
    error?: string;
    outcome?: WorkStoreRpcOutcome;
  };
  if (!envelope.ok || !envelope.result)
    throw new AuthorityTransportError(envelope.error ?? 'Remote RPC returned no result', envelope.outcome ?? 'unknown');
  return envelope.result;
}

function sshArgs(config: WorkAuthorityConfig): string[] {
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'Compression=yes',
    '--',
    config.sshTarget,
    buildAuthorityRemoteCommand(config),
  ];
}
const SSH_EXEC_OPTIONS = { encoding: 'utf8' as const, maxBuffer: 128 * 1024 * 1024, timeout: 120000 };

function sshFailure(config: WorkAuthorityConfig, error: unknown, stdout?: Buffer | string): WorkStoreRpcResponse {
  if (error instanceof AuthorityTransportError) throw error;
  if (stdout) {
    try {
      return parseRpcEnvelope(stdout.toString());
    } catch (remoteError) {
      if (remoteError instanceof AuthorityTransportError) throw remoteError;
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  throw new Error(`Remote development authority ${config.sshTarget} failed: ${message.slice(0, 2000)}`);
}

function sshAuthorityTransport(configValue: WorkAuthorityConfig): WorkAuthorityTransport {
  const config = validateAuthorityConfig(configValue);
  return (request) => {
    try {
      const stdout = execFileSync('ssh', sshArgs(config), {
        ...SSH_EXEC_OPTIONS,
        input: JSON.stringify(request),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return parseRpcEnvelope(stdout);
    } catch (error) {
      return sshFailure(config, error, (error as { stdout?: Buffer | string }).stdout);
    }
  };
}

function sshAuthorityQueryTransport(configValue: WorkAuthorityConfig): WorkAuthorityQueryTransport {
  const config = validateAuthorityConfig(configValue);
  return (request) =>
    new Promise((resolve, reject) => {
      const child = execFile('ssh', sshArgs(config), SSH_EXEC_OPTIONS, (error, stdout) => {
        try {
          if (error) resolve(sshFailure(config, error, stdout));
          else {
            try {
              resolve(parseRpcEnvelope(stdout));
            } catch (parseError) {
              resolve(sshFailure(config, parseError));
            }
          }
        } catch (failure) {
          reject(failure);
        }
      });
      // An ssh that exits before reading its input surfaces through the callback.
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify(request));
    });
}

function requireTokenChoice(token: string | null | undefined): string | null {
  if (token === undefined) {
    throw new Error('Development authority transport needs an access token, or null when this process has none');
  }
  return token;
}

function httpsTransport(
  url: string,
  token: string,
  post: HttpsPost,
  fallback: (request: WorkStoreRpcRequest, reason: string) => WorkStoreRpcResponse,
): WorkAuthorityTransport {
  return (request) => {
    const attempt = classifyHttpsAttempt(post(url, token, JSON.stringify(request)));
    if (attempt.kind === 'failed') {
      if (request.operation === 'invoke' && attempt.delivered === 'maybe')
        throw new Error(`Remote development authority ${url} failed after the request may have run: ${attempt.reason}`);
      return fallback(request, attempt.reason);
    }
    try {
      return parseRpcEnvelope(attempt.body);
    } catch (error) {
      if (error instanceof AuthorityTransportError || request.operation === 'invoke') throw error;
      return fallback(request, 'unreadable response');
    }
  };
}

export function authorityTransport(
  configValue: WorkAuthorityConfig,
  options: {
    ssh?: WorkAuthorityTransport;
    token: string | null;
    post?: HttpsPost;
    warn?: (message: string) => void;
  },
): WorkAuthorityTransport {
  const config = validateAuthorityConfig(configValue);
  const ssh = options.ssh ?? sshAuthorityTransport(config);
  const token = requireTokenChoice(options.token);
  if (!config.https || !token) return ssh;
  const warn = options.warn ?? ((message: string) => process.stderr.write(`${message}\n`));
  const viaHttps = httpsTransport(config.https.url, token, options.post ?? postWorkRpc, (request, reason) => {
    warn(`Development authority HTTPS failed (${reason}); using SSH`);
    return ssh(request);
  });
  return (request) => (request.operation === 'merge' ? ssh(request) : viaHttps(request));
}

function httpsQueryTransport(
  url: string,
  token: string,
  post: HttpsPostAsync,
  fallback: (request: WorkStoreQueryRequest, reason: string) => Promise<WorkStoreRpcResponse>,
): WorkAuthorityQueryTransport {
  return async (request) => {
    const attempt = classifyHttpsAttempt(await post(url, token, JSON.stringify(request)));
    if (attempt.kind === 'failed') return fallback(request, attempt.reason);
    try {
      return parseRpcEnvelope(attempt.body);
    } catch (error) {
      if (error instanceof AuthorityTransportError) throw error;
      return fallback(request, 'unreadable response');
    }
  };
}

export function authorityQueryTransport(
  configValue: WorkAuthorityConfig,
  options: {
    ssh?: WorkAuthorityQueryTransport;
    token: string | null;
    post?: HttpsPostAsync;
    warn?: (message: string) => void;
  },
): WorkAuthorityQueryTransport {
  const config = validateAuthorityConfig(configValue);
  const ssh = options.ssh ?? sshAuthorityQueryTransport(config);
  const token = requireTokenChoice(options.token);
  if (!config.https || !token) return ssh;
  const warn = options.warn ?? ((message: string) => process.stderr.write(`${message}\n`));
  return httpsQueryTransport(config.https.url, token, options.post ?? postWorkRpcAsync, (request, reason) => {
    warn(`Development authority HTTPS failed (${reason}); using SSH`);
    return ssh(request);
  });
}

function httpsOnlyFailure(url: string, reason: string): never {
  throw new AuthorityTransportError(
    `Development authority ${url} could not be reached over HTTPS (${reason}); this machine has no SSH fallback, so the request was not sent`,
    'rejected',
  );
}

export function machineClientTransports(
  config: WorkAuthorityClientConfig,
  options: { token: string | null; post?: HttpsPost; postAsync?: HttpsPostAsync },
): { transport: WorkAuthorityTransport; queryTransport: WorkAuthorityQueryTransport } {
  const token = requireTokenChoice(options.token);
  if (!token)
    throw new Error(
      `${WORK_AUTHORITY_CLIENT_FILE} points this machine at ${config.https.url}, but there is no access token: set ${ACCESS_TOKEN_ENV} or write ${ACCESS_TOKEN_FILE} next to it`,
    );
  const url = config.https.url;
  const viaHttps = httpsTransport(url, token, options.post ?? postWorkRpc, (_request, reason) =>
    httpsOnlyFailure(url, reason),
  );
  return {
    transport: (request) => {
      if (request.operation === 'merge')
        throw new Error('A machine client cannot bind; it has no local store to merge');
      return viaHttps(request);
    },
    queryTransport: httpsQueryTransport(url, token, options.postAsync ?? postWorkRpcAsync, async (_request, reason) =>
      httpsOnlyFailure(url, reason),
    ),
  };
}

function invalidateVerification(item: WorkItem): void {
  item.verificationEpoch = (item.verificationEpoch ?? 0) + 1;
  item.integratedRevision = null;
  delete item.integrationVerification;
}

function authorizationState(item: WorkItem | undefined): string | undefined {
  return (
    item &&
    JSON.stringify({
      id: item.id,
      authorizedBy: item.authorizedBy,
      approval: item.approval,
      design: item.design,
      kind: item.kind,
      module: item.module,
      purpose: item.purpose,
      impact: item.impact,
      description: item.description,
      acceptance: item.acceptance,
      dependencies: item.dependencies,
    })
  );
}

export function proposalReferences(items: WorkItem[], proposalPath: string, excludeId: string): string[] {
  const handedTo = new Set(
    items.flatMap((item) =>
      item.proposalRetained?.path === proposalPath && item.proposalRetained.handoffTo
        ? [item.proposalRetained.handoffTo]
        : [],
    ),
  );
  return items
    .filter(
      (item) =>
        item.id !== excludeId &&
        !['done', 'withdrawn'].includes(item.status) &&
        (handedTo.has(item.id) ||
          (item.design?.size === 'large' && item.design.plan.split('#', 1)[0] === proposalPath)),
    )
    .map((item) => item.id)
    .sort();
}
export const SESSION_ID_PATTERN = /^(claude|codex|other)-\d{13}-[a-z0-9]{1,8}$/;

export function developmentRoot(root: string): string {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.dirname(common);
  } catch {
    return path.resolve(root);
  }
}
export function workStorePath(root = process.cwd()): string {
  return path.join(installDataDir(developmentRoot(root)), 'development.sqlite');
}

function snapshotDatabase(db: Database.Database, includeInternal = false): WorkStoreSnapshot {
  return db
    .transaction(() => ({
      version: 1 as const,
      metadata: (
        db.prepare('SELECT key,value FROM work_metadata ORDER BY key').all() as Array<{ key: string; value: string }>
      ).filter(
        (row) =>
          row.key !== DESK_TABLES_KEY &&
          (includeInternal || (row.key !== AUTHORITY_METADATA_KEY && !row.key.startsWith(AUTHORITY_RECEIPT_PREFIX))),
      ),
      items: db.prepare('SELECT id,payload FROM work_items ORDER BY rowid').all() as Array<{
        id: string;
        payload: string;
      }>,
      history: db.prepare('SELECT item_id AS itemId,payload FROM work_history ORDER BY rowid').all() as Array<{
        itemId: string;
        payload: string;
      }>,
      executions: db
        .prepare('SELECT id,item_id AS itemId,status,payload FROM work_executions ORDER BY rowid')
        .all() as Array<{ id: string; itemId: string; status: string; payload: string }>,
      sessions: db.prepare('SELECT id,payload FROM work_sessions ORDER BY rowid').all() as Array<{
        id: string;
        payload: string;
      }>,
    }))
    .deferred();
}

export function snapshotWorkStore(file: string): WorkStoreSnapshot {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  try {
    return snapshotDatabase(db);
  } finally {
    db.close();
  }
}

export function readWorkAuthorityConfig(file: string): WorkAuthorityConfig | null {
  if (!fs.existsSync(file)) return null;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare("SELECT value FROM work_metadata WHERE key='work-authority'").get() as
      { value: string } | undefined;
    return row ? validateAuthorityConfig(JSON.parse(row.value)) : null;
  } catch (error) {
    if (error instanceof Error && error.message.includes('no such table')) return null;
    throw error;
  } finally {
    db.close();
  }
}

function machineClientFor(
  root: string,
  client: WorkAuthorityClientConfig | null | undefined,
): WorkAuthorityClientConfig | null {
  return client && !servesDeclaredInstall(developmentRoot(root)) ? client : null;
}

export function workStoreAvailable(root: string, machineClient: WorkAuthorityClientConfig | null): boolean {
  return fs.existsSync(workStorePath(root)) || machineClientFor(root, machineClient) !== null;
}

export function openWorkStore(
  root: string,
  options: {
    accessToken: string | null;
    readonly?: boolean;
    machineClient?: WorkAuthorityClientConfig | null;
    authorityTransport?: WorkAuthorityTransport;
    authorityQueryTransport?: WorkAuthorityQueryTransport;
  },
): WorkStore {
  const accessToken = requireTokenChoice(options.accessToken);
  const file = workStorePath(root);
  const authority = readWorkAuthorityConfig(file);
  if (authority)
    return new WorkStore(file, {
      readonly: options.readonly,
      authority: {
        transport: options.authorityTransport ?? authorityTransport(authority, { token: accessToken }),
        queryTransport:
          options.authorityQueryTransport ??
          (options.authorityTransport ? undefined : authorityQueryTransport(authority, { token: accessToken })),
      },
    });
  const client = machineClientFor(root, options.machineClient);
  if (client) {
    const transports = options.authorityTransport
      ? { transport: options.authorityTransport, queryTransport: options.authorityQueryTransport }
      : machineClientTransports(client, { token: accessToken });
    return new WorkStore(file, { readonly: options.readonly, authority: transports });
  }
  if (!options.readonly && !fs.existsSync(file) && !testRunner() && !servesDeclaredInstall(developmentRoot(root)))
    throw new Error(
      `This checkout has no development registry: ${file} does not exist and this machine has no ${WORK_AUTHORITY_CLIENT_FILE}. ` +
        `Write {"version":1,"https":{"url":"<authority>/work-rpc"}} to that file in the configuration directory, with an access token in ${ACCESS_TOKEN_FILE} beside it, or run from the install's checkout.`,
    );
  return new WorkStore(file, { readonly: options.readonly });
}

function writeSnapshotFile(file: string, snapshot: WorkStoreSnapshot): void {
  const descriptor = fs.openSync(file, 'wx', 0o600);
  fs.closeSync(descriptor);
  const db = new Database(file);
  let completed = false;
  try {
    initializeDatabase(db);
    db.transaction(() => {
      for (const row of snapshot.metadata)
        db.prepare('INSERT INTO work_metadata(key,value) VALUES (?,?)').run(row.key, row.value);
      for (const row of snapshot.items)
        db.prepare('INSERT INTO work_items(id,payload) VALUES (?,?)').run(row.id, row.payload);
      for (const row of snapshot.history)
        db.prepare('INSERT INTO work_history(item_id,payload) VALUES (?,?)').run(row.itemId, row.payload);
      for (const row of snapshot.executions)
        db.prepare('INSERT INTO work_executions(id,item_id,status,payload) VALUES (?,?,?,?)').run(
          row.id,
          row.itemId,
          row.status,
          row.payload,
        );
      for (const row of snapshot.sessions)
        db.prepare('INSERT INTO work_sessions(id,payload) VALUES (?,?)').run(row.id, row.payload);
    })();
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.pragma('journal_mode = DELETE');
    completed = true;
  } finally {
    db.close();
    if (!completed) fs.rmSync(file, { force: true });
  }
  fs.chmodSync(file, 0o600);
}

function backupSnapshot(databaseFile: string, snapshot: WorkStoreSnapshot, stableId?: string): string {
  if (stableId) {
    const backup = `${databaseFile}${AUTHORITY_BACKUP_MARKER}${stableId}`;
    if (fs.existsSync(backup)) {
      if (snapshotDigest(snapshotWorkStore(backup)) !== snapshotDigest(snapshot))
        throw new Error(`Existing authority backup does not match this binding: ${backup}`);
      return backup;
    }
    writeSnapshotFile(backup, snapshot);
    return backup;
  }
  const suffix = `${new Date().toISOString().replaceAll(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const backup = `${databaseFile}${AUTHORITY_BACKUP_MARKER}${suffix}`;
  writeSnapshotFile(backup, snapshot);
  return backup;
}

function materializedHistory(rows: Array<{ itemId: string; payload: string }>): Array<{
  itemId: string;
  row: MaterializedRow;
}> {
  const byItem = new Map<string, number[]>();
  rows.forEach((row, index) => {
    const indexes = byItem.get(row.itemId);
    if (indexes) indexes.push(index);
    else byItem.set(row.itemId, [index]);
  });
  const out = new Array<{ itemId: string; row: MaterializedRow }>(rows.length);
  for (const [itemId, indexes] of byItem) {
    const materialized = materialize(indexes.map((index) => JSON.parse(rows[index].payload) as StoredHistoryRow));
    indexes.forEach((index, position) => (out[index] = { itemId, row: materialized[position] }));
  }
  return out;
}

const withoutStamp = (item: WorkItem) => {
  const { updatedAt: _updatedAt, status: _status, ...rest } = item;
  return JSON.stringify(rest);
};

function exactPrefix<T>(shorter: T[], longer: T[], key: (value: T) => string): boolean {
  return shorter.length <= longer.length && shorter.every((value, index) => key(value) === key(longer[index]));
}

function withoutExecutionExtensions(execution: WorkExecution): Omit<WorkExecution, 'archive' | 'corrections'> {
  const { archive: _archive, corrections: _corrections, ...core } = execution;
  return core;
}

function mergeExecutionExtensions(
  left: WorkExecution,
  right: WorkExecution,
): Pick<WorkExecution, 'archive' | 'corrections'> {
  const leftCorrections = left.corrections ?? [];
  const rightCorrections = right.corrections ?? [];
  let corrections: ExecutionCorrection[];
  let correctionPreference: 'left' | 'right' | 'equal';
  if (exactPrefix(leftCorrections, rightCorrections, JSON.stringify)) {
    corrections = rightCorrections;
    correctionPreference = leftCorrections.length === rightCorrections.length ? 'equal' : 'right';
  } else if (exactPrefix(rightCorrections, leftCorrections, JSON.stringify)) {
    corrections = leftCorrections;
    correctionPreference = 'left';
  } else throw new Error(`Divergent execution corrections: ${left.id}`);
  let archive = left.archive;
  if (JSON.stringify(left.archive) !== JSON.stringify(right.archive)) {
    if (correctionPreference === 'left') archive = left.archive;
    else if (correctionPreference === 'right') archive = right.archive;
    else if (left.archive.status === 'synced' && right.archive.status === 'synced')
      throw new Error(`Conflicting archive receipts: ${left.id}`);
    else if (right.archive.status === 'synced') archive = right.archive;
    else if (left.archive.status !== 'synced') {
      if (left.archive.error && right.archive.error && left.archive.error !== right.archive.error)
        throw new Error(`Conflicting archive errors: ${left.id}`);
      archive = left.archive.error ? left.archive : right.archive;
    }
  }
  return { archive, ...(corrections.length ? { corrections } : {}) };
}

function isExecutionAdvance(older: WorkExecution, newer: WorkExecution): boolean {
  if (older.id !== newer.id || older.itemId !== newer.itemId || older.status !== 'running') return false;
  if (!['completed', 'blocked'].includes(newer.status) || older.report !== null || older.finishedAt !== null)
    return false;
  const stable = [
    'itemSnapshot',
    'itemAt',
    'id',
    'itemId',
    'role',
    'agent',
    'session',
    'topic',
    'worktree',
    'startedAt',
    'deadline',
  ] as const;
  return stable.every((field) => JSON.stringify(older[field]) === JSON.stringify(newer[field]));
}

function mergeExecutionPayload(
  leftRow: WorkStoreSnapshot['executions'][number],
  rightRow: typeof leftRow,
  prefer: 'left' | 'right' | 'equal',
) {
  if (leftRow.payload === rightRow.payload) return leftRow;
  const left = JSON.parse(leftRow.payload) as WorkExecution;
  const right = JSON.parse(rightRow.payload) as WorkExecution;
  const leftCore = JSON.stringify(withoutExecutionExtensions(left));
  const rightCore = JSON.stringify(withoutExecutionExtensions(right));
  let base: WorkExecution;
  if (leftCore === rightCore) base = prefer === 'right' ? right : left;
  else if (prefer === 'right' && isExecutionAdvance(left, right)) base = right;
  else if (prefer === 'left' && isExecutionAdvance(right, left)) base = left;
  else throw new Error(`Divergent execution state: ${left.id}`);
  const extensions = mergeExecutionExtensions(left, right);
  const merged = { ...base, ...extensions };
  return { id: merged.id, itemId: merged.itemId, status: merged.status, payload: JSON.stringify(merged) };
}

function mergeSnapshots(current: WorkStoreSnapshot, incoming: WorkStoreSnapshot): WorkStoreSnapshot {
  if (incoming.version !== 1) throw new Error('Unsupported work store snapshot version');
  const merged: WorkStoreSnapshot = structuredClone(current);
  const itemById = new Map(merged.items.map((row) => [row.id, row]));
  const historyFor = (snapshot: WorkStoreSnapshot, itemId: string) =>
    snapshot.history.filter((row) => row.itemId === itemId);
  const executionsFor = (snapshot: WorkStoreSnapshot, itemId: string) =>
    snapshot.executions.filter((row) => row.itemId === itemId);

  for (const incomingItem of incoming.items) {
    const currentItem = itemById.get(incomingItem.id);
    if (!currentItem) {
      merged.items.push(incomingItem);
      merged.history.push(...historyFor(incoming, incomingItem.id));
      merged.executions.push(...executionsFor(incoming, incomingItem.id));
      itemById.set(incomingItem.id, incomingItem);
      continue;
    }
    const currentHistory = historyFor(current, incomingItem.id);
    const incomingHistory = historyFor(incoming, incomingItem.id);
    const currentStates = materializedHistory(currentHistory).map(({ row }) => JSON.stringify(row));
    const incomingStates = materializedHistory(incomingHistory).map(({ row }) => JSON.stringify(row));
    const currentIsPrefix = exactPrefix(currentStates, incomingStates, (row) => row);
    const incomingIsPrefix = exactPrefix(incomingStates, currentStates, (row) => row);
    if (!currentIsPrefix && !incomingIsPrefix) throw new Error(`Divergent history for work item ${incomingItem.id}`);
    const prefer =
      currentHistory.length < incomingHistory.length
        ? 'right'
        : currentHistory.length > incomingHistory.length
          ? 'left'
          : 'equal';
    if (prefer === 'right') {
      currentItem.payload = incomingItem.payload;
      merged.history.push(...incomingHistory.slice(currentHistory.length));
    } else if (prefer === 'equal' && currentItem.payload !== incomingItem.payload) {
      throw new Error(`Divergent current payload for work item ${incomingItem.id}`);
    }

    const currentExecutions = executionsFor(current, incomingItem.id);
    const incomingExecutions = executionsFor(incoming, incomingItem.id);
    const currentIds = currentExecutions.map((row) => row.id);
    const incomingIds = incomingExecutions.map((row) => row.id);
    if (!exactPrefix(currentIds, incomingIds, String) && !exactPrefix(incomingIds, currentIds, String))
      throw new Error(`Divergent execution sequence for work item ${incomingItem.id}`);
    const common = Math.min(currentExecutions.length, incomingExecutions.length);
    for (let index = 0; index < common; index += 1) {
      const combined = mergeExecutionPayload(currentExecutions[index], incomingExecutions[index], prefer);
      const target = merged.executions.find((row) => row.id === combined.id)!;
      Object.assign(target, combined);
    }
    if (incomingExecutions.length > currentExecutions.length) {
      if (prefer !== 'right') throw new Error(`Incoming execution suffix lacks matching history: ${incomingItem.id}`);
      merged.executions.push(...incomingExecutions.slice(currentExecutions.length));
    } else if (currentExecutions.length > incomingExecutions.length && prefer !== 'left') {
      throw new Error(`Current execution suffix lacks matching history: ${incomingItem.id}`);
    }
  }

  const sessionById = new Map(merged.sessions.map((row) => [row.id, row]));
  for (const session of incoming.sessions) {
    const existing = sessionById.get(session.id);
    if (existing && existing.payload !== session.payload) throw new Error(`Conflicting issued session: ${session.id}`);
    if (!existing) {
      merged.sessions.push(session);
      sessionById.set(session.id, session);
    }
  }
  const metadataByKey = new Map(merged.metadata.map((row) => [row.key, row]));
  for (const metadata of incoming.metadata) {
    if (metadata.key === AUTHORITY_METADATA_KEY || metadata.key.startsWith(AUTHORITY_RECEIPT_PREFIX)) continue;
    const existing = metadataByKey.get(metadata.key);
    if (metadata.key === 'legacy-import' && existing) continue;
    if (existing && existing.value !== metadata.value) throw new Error(`Conflicting work metadata: ${metadata.key}`);
    if (!existing) {
      merged.metadata.push(metadata);
      metadataByKey.set(metadata.key, metadata);
    }
  }
  return merged;
}

function applyMergedSnapshot(db: Database.Database, before: WorkStoreSnapshot, after: WorkStoreSnapshot): void {
  const beforeItems = new Map(before.items.map((row) => [row.id, row.payload]));
  for (const row of after.items)
    if (beforeItems.get(row.id) !== row.payload)
      db.prepare(
        'INSERT INTO work_items(id,payload) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload',
      ).run(row.id, row.payload);
  for (const row of after.history.slice(before.history.length))
    db.prepare('INSERT INTO work_history(item_id,payload) VALUES (?,?)').run(row.itemId, row.payload);
  const beforeExecutions = new Map(before.executions.map((row) => [row.id, row.payload]));
  for (const row of after.executions)
    if (beforeExecutions.get(row.id) !== row.payload)
      db.prepare(
        'INSERT INTO work_executions(id,item_id,status,payload) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload',
      ).run(row.id, row.itemId, row.status, row.payload);
  const beforeSessions = new Set(before.sessions.map((row) => row.id));
  for (const row of after.sessions)
    if (!beforeSessions.has(row.id))
      db.prepare('INSERT INTO work_sessions(id,payload) VALUES (?,?)').run(row.id, row.payload);
  const beforeMetadata = new Set(before.metadata.map((row) => row.key));
  for (const row of after.metadata)
    if (!beforeMetadata.has(row.key))
      db.prepare('INSERT INTO work_metadata(key,value) VALUES (?,?)').run(row.key, row.value);
}

function snapshotDigest(snapshot: WorkStoreSnapshot): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function installWriteFreeze(db: Database.Database): void {
  for (const table of ['work_items', 'work_history', 'work_executions', 'work_sessions', 'work_metadata'])
    for (const operation of ['INSERT', 'UPDATE', 'DELETE'])
      db.exec(
        `CREATE TRIGGER IF NOT EXISTS freeze_${table}_${operation.toLowerCase()} BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, '${AUTHORITY_FREEZE_MESSAGE.replaceAll("'", "''")}'); END;`,
      );
}

export function handleWorkStoreRpc(file: string, request: WorkStoreRpcRequest): WorkStoreRpcResponse {
  const configured = readWorkAuthorityConfig(file);
  if (configured) throw new Error('Authority RPC endpoint cannot forward to another configured authority');
  if (request.operation === 'query') {
    if (!QUERIES.has(request.method) || !Array.isArray(request.args))
      throw new WorkStoreRpcError(`Unsupported work store RPC query: ${String(request.method)}`, 'rejected');
    const store = new WorkStore(file, { readonly: true });
    try {
      const callable = store[request.method] as unknown as (...args: unknown[]) => unknown;
      try {
        return { operation: 'query', result: callable.apply(store, request.args) };
      } catch (error) {
        throw new WorkStoreRpcError(error instanceof Error ? error.message : String(error), 'rejected');
      }
    } finally {
      store.close();
    }
  }
  if (request.operation === 'invoke') {
    if (!MUTATIONS.has(request.method))
      throw new WorkStoreRpcError(`Unsupported work store RPC method: ${String(request.method)}`, 'rejected');
    if (request.method === 'design' && !(request.args?.[1] as WorkItemDesign | undefined)?.brief)
      throw new WorkStoreRpcError(BRIEF_REQUIRED, 'rejected');
    if (request.readonly) throw new WorkStoreRpcError('Readonly work store cannot mutate the authority', 'rejected');
    const store = new WorkStore(file);
    try {
      const callable = store[request.method] as unknown as (...args: unknown[]) => unknown;
      try {
        return { operation: 'invoke', result: callable.apply(store, request.args) };
      } catch (error) {
        throw new WorkStoreRpcError(error instanceof Error ? error.message : String(error), 'rejected');
      }
    } finally {
      store.close();
    }
  }
  if ((request as { operation?: unknown }).operation !== 'merge')
    throw new Error(`Unsupported work store RPC operation: ${String((request as { operation?: unknown }).operation)}`);
  if (!request.bindingId || !/^bind-[a-f0-9]{64}$/.test(request.bindingId)) throw new Error('Invalid binding ID');
  const db = new Database(file);
  initializeDatabase(db);
  try {
    return db
      .transaction(() => {
        const digest = snapshotDigest(request.snapshot);
        const receiptKey = `${AUTHORITY_RECEIPT_PREFIX}${request.bindingId}`;
        const receipt = db.prepare('SELECT value FROM work_metadata WHERE key=?').get(receiptKey) as
          { value: string } | undefined;
        if (receipt) {
          const recorded = JSON.parse(receipt.value) as { digest: string; backupPath: string };
          if (recorded.digest !== digest) throw new Error('Binding ID was already used for a different snapshot');
          return {
            operation: 'merge' as const,
            snapshot: snapshotDatabase(db),
            backupPath: recorded.backupPath,
            repeated: true,
            databasePath: file,
          };
        }
        for (const row of request.snapshot.items) {
          const incoming = JSON.parse(row.payload) as WorkItem;
          if (!incoming.authorizedBy && !incoming.approval) continue;
          const existing = db.prepare('SELECT payload FROM work_items WHERE id=?').get(row.id) as
            { payload: string } | undefined;
          const current = existing ? (JSON.parse(existing.payload) as WorkItem) : undefined;
          if (authorizationState(current) !== authorizationState(incoming))
            throw new WorkStoreRpcError(
              'Snapshot cannot introduce or change authorization; design again on the authority',
              'rejected',
            );
        }
        const knownAuthorizations = new Set(
          materializedHistory(
            db.prepare('SELECT item_id AS itemId,payload FROM work_history ORDER BY rowid').all() as Array<{
              itemId: string;
              payload: string;
            }>,
          ).map(({ row }) => authorizationState(row.snapshot)),
        );
        for (const row of db.prepare('SELECT payload FROM work_items').all() as Array<{ payload: string }>)
          knownAuthorizations.add(authorizationState(JSON.parse(row.payload)));
        for (const { row } of materializedHistory(request.snapshot.history)) {
          const snapshot = row.snapshot;
          if ((snapshot?.authorizedBy || snapshot?.approval) && !knownAuthorizations.has(authorizationState(snapshot)))
            throw new WorkStoreRpcError('Snapshot cannot introduce authorization history', 'rejected');
        }
        const before = snapshotDatabase(db, true);
        const backupPath = backupSnapshot(file, before);
        const after = mergeSnapshots(snapshotDatabase(db), request.snapshot);
        applyMergedSnapshot(db, snapshotDatabase(db), after);
        db.prepare('INSERT INTO work_metadata(key,value) VALUES (?,?)').run(
          receiptKey,
          JSON.stringify({ digest, backupPath, at: now() }),
        );
        return {
          operation: 'merge' as const,
          snapshot: snapshotDatabase(db),
          backupPath,
          repeated: false,
          databasePath: file,
        };
      })
      .immediate();
  } finally {
    db.close();
  }
}

export function bindWorkStoreAuthority(
  localFile: string,
  configValue: WorkAuthorityConfig,
  transport: WorkAuthorityTransport = sshAuthorityTransport(configValue),
): {
  bindingId: string;
  localBackup: string;
  remoteBackup: string;
  remoteDatabase: string;
  repeated: boolean;
} {
  const config = validateAuthorityConfig(configValue);
  const existing = readWorkAuthorityConfig(localFile);
  if (existing) {
    if (JSON.stringify(existing) === JSON.stringify(config))
      return { bindingId: 'already-bound', localBackup: '', remoteBackup: '', remoteDatabase: '', repeated: true };
    const withoutHttps = ({ https: _https, ...rest }: WorkAuthorityConfig) => JSON.stringify(rest);
    if (withoutHttps(existing) !== withoutHttps(config))
      throw new Error('Work store is already bound to another authority');
    updateAuthorityTransport(localFile, config);
    return { bindingId: 'transport-updated', localBackup: '', remoteBackup: '', remoteDatabase: '', repeated: true };
  }
  const db = new Database(localFile);
  initializeDatabase(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const snapshot = snapshotDatabase(db);
    const bindingId = `bind-${createHash('sha256').update(JSON.stringify({ config, snapshot })).digest('hex')}`;
    const localBackup = backupSnapshot(localFile, snapshotDatabase(db, true), bindingId);
    let response: WorkStoreRpcResponse;
    try {
      response = transport({ operation: 'merge', snapshot, bindingId });
    } catch (error) {
      throw new Error(
        `Authority bind outcome is unknown but safe to retry with the unchanged local database: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (response.operation !== 'merge') throw new Error('Authority returned the wrong bind response');
    db.prepare('INSERT INTO work_metadata(key,value) VALUES (?,?)').run(AUTHORITY_METADATA_KEY, JSON.stringify(config));
    installWriteFreeze(db);
    db.exec('COMMIT');
    return {
      bindingId,
      localBackup,
      remoteBackup: response.backupPath,
      remoteDatabase: response.databasePath,
      repeated: response.repeated,
    };
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}

function updateAuthorityTransport(localFile: string, config: WorkAuthorityConfig): void {
  const db = new Database(localFile, { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 5000');
    db.transaction(() => {
      db.exec('DROP TRIGGER IF EXISTS freeze_work_metadata_update');
      db.prepare('UPDATE work_metadata SET value=? WHERE key=?').run(JSON.stringify(config), AUTHORITY_METADATA_KEY);
      installWriteFreeze(db);
    }).immediate();
  } finally {
    db.close();
  }
}

export class WorkStore {
  private db!: Database.Database;
  private remote?: {
    transport: WorkAuthorityTransport;
    queryTransport: WorkAuthorityQueryTransport;
    readonly: boolean;
  };
  constructor(
    private readonly file: string,
    options: {
      readonly?: boolean;
      authority?: {
        transport: WorkAuthorityTransport;
        queryTransport?: WorkAuthorityQueryTransport;
      };
    } = {},
  ) {
    if (options.authority) {
      const { transport, queryTransport } = options.authority;
      this.remote = {
        transport,
        queryTransport: queryTransport ?? (async (request) => transport(request)),
        readonly: options.readonly ?? false,
      };
      return;
    }
    if (!options.readonly) fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file, { readonly: options.readonly ?? false, fileMustExist: options.readonly ?? false });
    this.db.pragma('busy_timeout = 5000');
    if (!options.readonly) {
      initializeDatabase(this.db);
      ensureDeskTables(this.db, () => backupSnapshot(this.file, snapshotDatabase(this.db, true)), now());
    }
  }
  close(): void {
    this.db?.close();
  }
  private remoteMutation<T>(method: WorkStoreMutation, args: unknown[]): T {
    if (!this.remote) throw new Error('Remote mutation called on a local work store');
    if (this.remote.readonly) throw new Error('Readonly work store cannot mutate the authority');
    try {
      const response = this.remote.transport({ operation: 'invoke', method, args: definedArgs(args), readonly: false });
      if (response.operation !== 'invoke') throw new Error('Authority returned the wrong mutation response');
      return response.result as T;
    } catch (error) {
      if (
        (error instanceof AuthorityTransportError || error instanceof WorkStoreRpcError) &&
        error.outcome === 'rejected'
      )
        throw new Error(
          `Remote work registry mutation ${method} was rejected by the authority: ${authorityHint(error.message)}`,
        );
      throw new Error(
        `Remote work registry mutation ${method} failed; outcome may be unknown. Inspect the authority before retrying: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  private remoteQuery<T>(method: WorkStoreQuery, args: unknown[]): T {
    if (!this.remote) throw new Error('Remote query called on a local work store');
    let response: WorkStoreRpcResponse;
    try {
      response = this.remote.transport({ operation: 'query', method, args: definedArgs(args) });
    } catch (error) {
      rethrowQueryFailure(error);
    }
    return queryResult<T>(response);
  }
  private progressiveQuery<T>(method: WorkStoreQuery, args: unknown[], fallback: () => T): T {
    try {
      return this.remoteQuery<T>(method, args);
    } catch (error) {
      if (error instanceof Error && error.message.includes('Unsupported work store RPC query')) return fallback();
      throw error;
    }
  }
  private async remoteQueryAsync<T>(method: WorkStoreQuery, args: unknown[]): Promise<T> {
    if (!this.remote) throw new Error('Remote query called on a local work store');
    let response: WorkStoreRpcResponse;
    try {
      response = await this.remote.queryTransport({ operation: 'query', method, args: definedArgs(args) });
    } catch (error) {
      rethrowQueryFailure(error);
    }
    return queryResult<T>(response);
  }
  async listAsync(filter: WorkItemFilter = {}): Promise<WorkItem[]> {
    if (this.remote) return this.remoteQueryAsync('list', [filter]);
    return this.list(filter);
  }
  async getAsync(id: string): Promise<WorkItemDetail> {
    if (this.remote) return this.remoteQueryAsync('get', [id]);
    return this.get(id);
  }
  async approvalsAsync(processed = false): Promise<WorkItem[]> {
    if (this.remote) return this.remoteQueryAsync('approvals', [processed]);
    return this.approvals(processed);
  }
  async groupsAsync(): Promise<GroupedView> {
    if (this.remote) return this.remoteQueryAsync('groups', []);
    return this.groups();
  }
  async executionsAsync(filter: WorkExecutionFilter = {}): Promise<WorkExecution[]> {
    if (this.remote) return this.remoteQueryAsync('executions', [filter]);
    return this.executions(filter);
  }
  features(): readonly StoreFeature[] {
    if (this.remote) return this.remoteQuery('features', []);
    return STORE_FEATURES;
  }
  private requireRemoteFeature(...features: StoreFeature[]): void {
    let supported: readonly string[];
    try {
      supported = this.features();
    } catch (error) {
      if (error instanceof Error && error.message.includes('Unsupported work store RPC query'))
        throw new Error(
          `The development authority does not support ${features[0]} yet; deploy the new commit there first`,
          {
            cause: error,
          },
        );
      throw error;
    }
    const missing = features.find((feature) => !supported.includes(feature));
    if (missing)
      throw new Error(`The development authority does not support ${missing} yet; deploy the new commit there first`);
  }
  recordSession(session: Omit<IssuedSession, 'issuedAt'>): IssuedSession {
    if (this.remote) return this.remoteMutation('recordSession', [session]);
    if (!SESSION_ID_PATTERN.test(session.id)) throw new Error(`Malformed session ID: ${session.id}`);
    this.db
      .prepare('INSERT OR IGNORE INTO work_sessions(id,payload) VALUES (?,?)')
      .run(session.id, JSON.stringify({ ...session, issuedAt: now() }));
    return this.issuedSession(session.id)!;
  }
  issuedSession(id: string): IssuedSession | null {
    if (this.remote) return this.remoteQuery('issuedSession', [id]);
    const row = this.db.prepare('SELECT payload FROM work_sessions WHERE id=?').get(id) as
      { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as IssuedSession) : null;
  }
  markMigrated(): void {
    if (this.remote) return this.remoteMutation('markMigrated', []);
    this.db.prepare("INSERT OR REPLACE INTO work_metadata(key,value) VALUES ('legacy-import',?)").run(now());
  }
  isMigrated(): boolean {
    if (this.remote) return this.remoteQuery('isMigrated', []);
    return !!this.db.prepare("SELECT 1 FROM work_metadata WHERE key='legacy-import'").get();
  }
  list(filter: WorkItemFilter = {}): WorkItem[] {
    if (this.remote) return this.remoteQuery('list', [filter]);
    const items = filter.status === 'awaiting-integration' ? this.candidates(INTEGRATION_CANDIDATE) : this.allItems();
    return items
      .filter(
        (item) =>
          (!filter.open || !isTerminal(item.status)) &&
          (!filter.status || item.status === filter.status) &&
          (!filter.kind || item.kind === filter.kind),
      )
      .sort(byPriority);
  }
  private allItems(): WorkItem[] {
    const rows = this.db.prepare('SELECT payload FROM work_items').all() as { payload: string }[];
    return this.normalized(rows.map((row) => JSON.parse(row.payload) as WorkItem));
  }
  private candidates(predicate: typeof PENDING_APPROVAL | typeof INTEGRATION_CANDIDATE): WorkItem[] {
    const rows = this.db.prepare(`SELECT payload FROM work_items WHERE ${predicate}`).all() as { payload: string }[];
    return rows.map(({ payload }) => {
      const item = this.read(JSON.parse(payload) as WorkItem);
      return withMainline(item, (id) => this.treeNode(id));
    });
  }
  summaries(filter: WorkItemFilter = {}): WorkItemSummary[] {
    if (this.remote) return this.remoteQuery('summaries', [filter]);
    return this.list(filter).map(({ id, title, kind, status }) => ({ id, title, kind, status }));
  }
  find(filter: FindFilter = {}): ReturnType<typeof findItems> {
    if (this.remote) return this.progressiveQuery('find', [filter], () => findItems(this.list(), filter));
    return findItems(this.list(), filter);
  }
  view(id: string, part?: ItemPart): ReturnType<typeof taskView> | ReturnType<typeof itemPart> {
    const project = (detail: WorkItemDetail) => (part ? itemPart(detail.item, part) : taskView(detail));
    if (this.remote) return this.progressiveQuery('view', [id, part], () => project(this.get(id)));
    return project(this.get(id));
  }
  historyEntries(id: string, options: { limit?: number; cursor?: string } = {}): ReturnType<typeof historyPage> {
    if (this.remote)
      return this.progressiveQuery('historyEntries', [id, options], () => historyPage(this.historyRows(id), options));
    return historyPage(this.historyRows(id), options);
  }
  historyEntry(
    id: string,
    seq: number,
    options: { field?: string; item?: boolean } = {},
  ): ReturnType<typeof historyEntry> {
    if (this.remote)
      return this.progressiveQuery('historyEntry', [id, seq, options], () =>
        historyEntry(this.historyRows(id), seq, options),
      );
    return historyEntry(this.historyRows(id), seq, options);
  }
  executionPage(id: string, options: { limit?: number; cursor?: string } = {}): ReturnType<typeof executionPage> {
    if (this.remote)
      return this.progressiveQuery('executionPage', [id, options], () =>
        executionPage(this.get(id).executions, options),
      );
    this.requireItem(id);
    return executionPage(this.executionsOf(id), options);
  }
  stats(): ReturnType<typeof verificationStats> {
    if (this.remote)
      return this.progressiveQuery('stats', [], () => {
        throw new Error('The work authority does not support stats yet; deploy it first');
      });
    const items = this.db.prepare("SELECT id, json_extract(payload,'$.kind') AS kind FROM work_items").all() as Array<{
      id: string;
      kind: ItemKind;
    }>;
    const rows = this.db
      .prepare(
        "SELECT item_id AS itemId, json_extract(payload,'$.role') AS role, status, json_extract(payload,'$.report.verdict') AS verdict, json_extract(payload,'$.retraction') IS NOT NULL AS retracted, json_extract(payload,'$.startedAt') AS startedAt FROM work_executions ORDER BY rowid",
      )
      .all() as Array<Omit<StatsExecution, 'retracted'> & { retracted: number }>;
    return verificationStats(
      items,
      rows.map((row) => ({ ...row, retracted: row.retracted === 1 })),
    );
  }
  executionView(executionId: string, options: { item?: boolean } = {}): ReturnType<typeof executionView> {
    const project = () => {
      const [execution] = this.executions({ id: executionId });
      if (!execution) throw new Error(`Unknown execution: ${executionId}`);
      return executionView(execution, options, options.item ? this.itemAtStart(execution) : null);
    };
    if (this.remote) return this.progressiveQuery('executionView', [executionId, options], project);
    return project();
  }
  private requireItem(id: string): void {
    if (!this.db.prepare('SELECT 1 FROM work_items WHERE id=?').get(id)) throw new Error(`Unknown work item: ${id}`);
  }
  private historyRows(id: string): HistoryRow[] {
    if (this.remote) return (this.get(id).history ?? []) as HistoryRow[];
    this.requireItem(id);
    return materialize(this.storedHistory(id));
  }
  private storedHistory(id: string): StoredHistoryRow[] {
    return (
      this.db.prepare('SELECT payload FROM work_history WHERE item_id=? ORDER BY rowid').all(id) as {
        payload: string;
      }[]
    ).map((row) => JSON.parse(row.payload) as StoredHistoryRow);
  }
  private appendHistory(item: WorkItem, meta: HistoryMeta): void {
    const row = historyRow(foldRows(this.storedHistory(item.id)), item, meta);
    this.db.prepare('INSERT INTO work_history(item_id,payload) VALUES (?,?)').run(item.id, JSON.stringify(row));
  }
  private designMark(item: Pick<WorkItem, 'design' | 'authorizedBy' | 'approval'>): string {
    return JSON.stringify([item.design ?? null, item.authorizedBy, item.approval?.id ?? null]);
  }
  private designMarkAt(execution: WorkExecution): string | null {
    const item = this.itemAtStart(execution);
    return item ? this.designMark(item) : null;
  }
  private itemAtStart(execution: WorkExecution): WorkItem | null {
    if (execution.itemSnapshot) return execution.itemSnapshot;
    if (!execution.itemAt) return null;
    if (this.remote) return null;
    return materialize(this.storedHistory(execution.itemId))[execution.itemAt.seq - 1]?.snapshot ?? null;
  }
  get(id: string): WorkItemDetail {
    if (this.remote) return this.remoteQuery('get', [id]);
    const row = this.db.prepare('SELECT payload FROM work_items WHERE id=?').get(id) as { payload: string } | undefined;
    if (!row) throw new Error(`Unknown work item: ${id}`);
    const executions = (
      this.db.prepare('SELECT payload FROM work_executions WHERE item_id=? ORDER BY rowid').all(id) as {
        payload: string;
      }[]
    ).map((r) => JSON.parse(r.payload) as WorkExecution);
    const rows = materialize(this.storedHistory(id));
    const changed = changedFields(rows);
    const history = rows.map(({ at, from, to, reason }, index) => ({ at, from, to, reason, changed: changed[index] }));
    const item = this.current(JSON.parse(row.payload) as WorkItem, executions);
    return { item: withMainline(item, (other) => (other === id ? item : this.treeNode(other))), executions, history };
  }
  private treeNode(id: string): TreeNode | undefined {
    const row = this.db.prepare('SELECT payload FROM work_items WHERE id=?').get(id) as { payload: string } | undefined;
    if (!row) return undefined;
    const raw = JSON.parse(row.payload) as WorkItem;
    return { id: raw.id, kind: raw.kind, status: raw.status, parent: storedParent(raw) };
  }
  private normalized(raw: WorkItem[]): WorkItem[] {
    const executions = this.executionsByItem();
    const items = raw.map((item) => this.current(item, executions.get(item.id) ?? []));
    const byId = new Map(items.map((item) => [item.id, item]));
    return items.map((item) => withMainline(item, (id) => byId.get(id)));
  }
  private current(raw: WorkItem, executions: WorkExecution[]): WorkItem {
    const item = treeShape(isLegacyItem(raw) ? fromLegacy(raw, executions).item : raw);
    const status = deriveStatus(item, executions);
    return status === item.status ? item : { ...item, status };
  }
  private executionsByItem(): Map<string, WorkExecution[]> {
    const byItem = new Map<string, WorkExecution[]>();
    for (const row of this.db.prepare('SELECT payload FROM work_executions ORDER BY rowid').all() as {
      payload: string;
    }[]) {
      const execution = JSON.parse(row.payload) as WorkExecution;
      const list = byItem.get(execution.itemId);
      if (list) list.push(execution);
      else byItem.set(execution.itemId, [execution]);
    }
    return byItem;
  }
  private executionsOf(id: string): WorkExecution[] {
    return (
      this.db.prepare('SELECT payload FROM work_executions WHERE item_id=? ORDER BY rowid').all(id) as {
        payload: string;
      }[]
    ).map((row) => JSON.parse(row.payload) as WorkExecution);
  }
  private save(item: WorkItem): void {
    item.updatedAt = now();
    item.status = deriveStatus(item, this.executionsOf(item.id));
    const previous = this.db.prepare('SELECT payload FROM work_items WHERE id=?').get(item.id) as
      { payload: string } | undefined;
    const old = previous ? (JSON.parse(previous.payload) as WorkItem) : null;
    const { mainline: _derived, ...stored } = item;
    this.appendHistory(stored, { at: item.updatedAt, from: old?.status ?? null, to: item.status, reason: item.reason });
    if (old?.status !== item.status)
      appendEvent(this.db, {
        at: item.updatedAt,
        kind: 'status',
        itemId: item.id,
        title: item.title,
        from: old?.status ?? null,
        to: item.status,
      });
    if (item.integratedRevision && !old?.integratedRevision)
      appendEvent(this.db, { at: item.updatedAt, kind: 'integrated', itemId: item.id, title: item.title });
    this.db
      .prepare('INSERT INTO work_items(id,payload) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload')
      .run(item.id, JSON.stringify(stored));
    queueMicrotask(() => {
      for (const listener of itemChangeListeners) {
        try {
          listener(this.file);
        } catch {}
      }
    });
  }
  private saveExecution(execution: WorkExecution): void {
    this.executionEvent(execution);
    this.db
      .prepare(
        'INSERT INTO work_executions(id,item_id,status,payload) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload',
      )
      .run(execution.id, execution.itemId, execution.status, JSON.stringify(execution));
  }
  private executionEvent(execution: WorkExecution): void {
    const previous = this.db.prepare('SELECT status FROM work_executions WHERE id=?').get(execution.id) as
      { status: WorkExecution['status'] } | undefined;
    const kind =
      !previous && execution.status === 'running'
        ? 'started'
        : previous?.status === 'running' && execution.status === 'completed' && execution.report
          ? execution.role === 'verification'
            ? execution.report.verdict === 'pass'
              ? 'verified'
              : 'sent-back'
            : execution.report.partial
              ? null
              : 'submitted'
          : null;
    if (!kind) return;
    const row = this.db
      .prepare("SELECT json_extract(payload,'$.title') AS title FROM work_items WHERE id=?")
      .get(execution.itemId) as { title: string | null } | undefined;
    appendEvent(this.db, {
      at: kind === 'started' ? execution.startedAt : (execution.finishedAt ?? now()),
      kind,
      itemId: execution.itemId,
      ...(row?.title ? { title: row.title } : {}),
      role: execution.role,
      agent: execution.agent,
      ...(execution.desk ? { desk: execution.desk } : {}),
      ...(execution.machine ? { machine: execution.machine } : {}),
    });
  }
  private draft(input: NewWorkItem, id: string, keep: AcceptanceCondition[] = []): WorkItem {
    for (const field of ['title', 'module', 'purpose', 'impact', 'description'] as const) required(input[field], field);
    if (!itemKinds.includes(input.kind)) throw new Error('Invalid item kind');
    const acceptance = conditionsFrom(input.acceptance, [], { keep });
    if (input.kind !== 'mainline' && !acceptance.some((condition) => condition.check === 'code'))
      throw new Error('acceptance needs at least one code condition for the independent verifier');
    strings(input.dependencies ?? [], 'dependencies');
    strings(input.sources ?? [], 'sources');
    strings(input.testPaths ?? [], 'testPaths');
    if (input.deduplicationKey !== undefined) required(input.deduplicationKey, 'deduplicationKey');
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(id)) throw new Error('Invalid item id');
    if (input.dependencies?.includes(id)) throw new Error('An item cannot depend on itself');
    for (const dependency of input.dependencies ?? [])
      if (this.get(dependency).item.kind === 'mainline')
        throw new Error(`${dependency} is a mainline; hang the item under it with parent instead of depending on it`);
    if (input.kind === 'mainline') {
      if (input.parent || input.mainline) throw new Error('A mainline is the root of its tree and hangs under no item');
      if (input.dependencies?.length) throw new Error('A mainline has no dependencies; order its items instead');
      if (input.rank !== undefined) validRank(input.rank);
    } else {
      if (input.rank !== undefined) throw new Error('rank applies only to mainlines');
    }
    if (
      input.priority !== undefined &&
      (!Number.isInteger(input.priority) || input.priority < 0 || input.priority > 100)
    )
      throw new Error('priority must be 0..100');
    return {
      title: input.title,
      kind: input.kind,
      module: input.module,
      purpose: input.purpose,
      impact: input.impact,
      description: input.description,
      acceptance,
      ...(input.deduplicationKey ? { deduplicationKey: input.deduplicationKey } : {}),
      ...(input.rank !== undefined ? { rank: input.rank } : {}),
      id,
      status: 'proposed',
      dependencies: input.dependencies ?? [],
      sources: input.sources ?? [],
      testPaths: input.testPaths ?? [],
      priority: input.priority ?? 0,
      authorizedBy: null,
      reason: null,
      revision: null,
      integratedRevision: null,
      createdAt: now(),
      updatedAt: now(),
    };
  }
  create(input: NewWorkItem): WorkItem {
    if (this.remote) {
      if (carriesMainlineFields(input)) this.requireRemoteFeature('mainline');
      if (input.parent !== undefined) this.requireRemoteFeature('parent-tree');
      return this.remoteMutation('create', [input]);
    }
    return this.db
      .transaction(() => {
        const item = this.draft(input, input.id ?? `DEV-${randomUUID().slice(0, 8)}`);
        const parent = input.parent ?? input.mainline ?? undefined;
        if (parent) {
          this.checkParent(item, parent);
          item.parent = parent;
        }
        if (item.kind === 'mainline') {
          if (typeof input.authorizedBy !== 'string' || !input.authorizedBy.trim())
            throw new Error('Only the user adds mainlines: authorizedBy with the user instruction is required');
          item.status = 'ready';
          item.authorizedBy = input.authorizedBy;
          if (item.rank !== undefined) item.rankAuthorizedBy = input.authorizedBy;
          item.reason = 'Mainline added by the user';
        }
        if (this.db.prepare('SELECT 1 FROM work_items WHERE id=?').get(item.id))
          throw new Error(`Item already exists: ${item.id}`);
        const existing =
          item.deduplicationKey &&
          this.list().find(
            (candidate) => candidate.deduplicationKey === item.deduplicationKey && !isTerminal(candidate.status),
          );
        if (existing) {
          existing.sources = [...new Set([...existing.sources, ...item.sources])];
          const duplicateReason = `Duplicate report matched deduplication key: ${item.deduplicationKey}\n${item.description}`;
          existing.reason = existing.reason ? `${existing.reason}\n${duplicateReason}` : duplicateReason;
          this.save(existing);
          return existing;
        }
        this.save(item);
        return this.get(item.id).item;
      })
      .immediate();
  }
  importItem(input: NewWorkItem): WorkItem {
    if (this.remote) return this.remoteMutation('importItem', [input]);
    return this.db
      .transaction(() => {
        if (input.id && this.db.prepare('SELECT 1 FROM work_items WHERE id=?').get(input.id))
          return this.get(input.id).item;
        return this.create(input);
      })
      .immediate();
  }
  amend(id: string, input: NewWorkItem, reason: string, options: { invalidateVerification?: boolean } = {}): WorkItem {
    if (this.remote) {
      if (carriesMainlineFields(input)) this.requireRemoteFeature('mainline');
      if (input.parent !== undefined) this.requireRemoteFeature('parent-tree');
      return this.remoteMutation('amend', [id, input, reason, options]);
    }
    return this.db
      .transaction(() => {
        required(reason, 'reason');
        const { item, executions } = this.get(id);
        if (isTerminal(item.status) || executions.some((e) => e.status === 'running'))
          throw new Error('Cannot amend a terminal item or an item with a running execution');
        if ((item.kind === 'mainline') !== (input.kind === 'mainline'))
          throw new Error(
            'A mainline keeps its kind; convert an item with mainline-declare, withdraw a mainline to retire it',
          );
        const requested =
          input.parent !== undefined
            ? input.parent
            : input.mainline !== undefined && input.mainline !== (item.mainline ?? null)
              ? input.mainline
              : undefined;
        const parent = requested === undefined ? item.parent : (requested ?? undefined);
        if (item.kind === 'mainline' && parent)
          throw new Error('A mainline is the root of its tree and hangs under no item');
        if (parent && parent !== item.parent) this.checkParent(item, parent);
        const validated = this.draft(
          {
            ...input,
            parent: undefined,
            mainline: undefined,
            rank: input.kind === 'mainline' ? undefined : input.rank,
          },
          id,
          item.acceptance,
        );
        const acceptance = mergeConditions(validated.acceptance, item.acceptance);
        if (item.kind === 'mainline') {
          if (input.rank !== undefined && input.rank !== item.rank)
            throw new Error('Change a mainline rank with mainline-rank and the user authorization');
          const amended: WorkItem = {
            ...item,
            title: validated.title,
            module: validated.module,
            purpose: validated.purpose,
            impact: validated.impact,
            description: validated.description,
            acceptance,
            sources: validated.sources,
            priority: validated.priority,
            reason,
          };
          this.save(amended);
          return amended;
        }
        const visited = new Set<string>();
        const reachesSelf = (dependency: string): boolean => {
          if (dependency === id) return true;
          if (visited.has(dependency)) return false;
          visited.add(dependency);
          return this.get(dependency).item.dependencies.some(reachesSelf);
        };
        if (validated.dependencies.some(reachesSelf)) throw new Error('Dependency cycle');
        const scopeChanged =
          acceptance !== item.acceptance ||
          JSON.stringify(validated.dependencies) !== JSON.stringify(item.dependencies);
        const testsChanged = JSON.stringify(validated.testPaths) !== JSON.stringify(item.testPaths);
        if (scopeChanged && (item.revision || item.authorizedBy) && !options.invalidateVerification)
          throw new Error('Scope or acceptance changes require explicit invalidateVerification');
        const amended: WorkItem = {
          ...item,
          title: validated.title,
          kind: validated.kind,
          module: validated.module,
          purpose: validated.purpose,
          impact: validated.impact,
          description: validated.description,
          acceptance,
          deduplicationKey: validated.deduplicationKey,
          reason,
          dependencies: validated.dependencies,
          sources: validated.sources,
          testPaths: validated.testPaths,
          priority: validated.priority,
        };
        if (parent) amended.parent = parent;
        else delete amended.parent;
        if (scopeChanged) {
          amended.status = 'proposed';
          amended.authorizedBy = null;
          delete amended.approval;
          delete amended.deferral;
        } else if (testsChanged) {
          invalidateVerification(amended);
          reopenCodeConditions(amended);
        }
        this.save(amended);
        return this.get(id).item;
      })
      .immediate();
  }
  design(id: string, design: WorkItemDesign, reason: string, authorizedBy?: string | null): WorkItem {
    const instruction = authorizedBy ?? null;
    if (instruction !== null && (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 4000))
      throw new Error('authorizedBy must quote the owner instruction (at most 4000 characters)');
    if (this.remote) {
      if (instruction === null) {
        this.requireRemoteFeature('web-approval');
        return this.remoteMutation('design', [id, design, reason]);
      }
      this.requireRemoteFeature('web-approval', 'owner-authorization');
      return this.remoteMutation('design', [id, design, reason, instruction]);
    }
    return this.db
      .transaction(() => {
        required(reason, 'reason');
        required(design.plan, 'plan');
        required(design.topic, 'topic');
        strings(design.scope, 'scope', true);
        if (!['small', 'large'].includes(design.size)) throw new Error('Design size must be small or large');
        if (design.brief !== undefined) validBrief(design.brief);
        if (
          design.size === 'large' &&
          (!/^docs\/proposals\/[^/]+\.md(?:#.*)?$/.test(design.plan) || design.plan.split('/').includes('..'))
        )
          throw new Error('Large changes require a docs/proposals Markdown plan');
        if (design.size === 'large') required(design.planContent, 'planContent');
        const { item, executions } = this.get(id);
        rejectMainline(item, 'design');
        if (
          instruction !== null &&
          this.lastApprovalDecision(id) === 'rejected' &&
          this.earlierInstructions(id).has(instruction.trim())
        )
          throw new Error('The owner rejected a design of this item; authorizedBy must quote a new instruction');
        if (
          !['proposed', 'deferred', 'designed', 'ready'].includes(item.status) ||
          executions.some((e) => e.status === 'running')
        )
          throw new Error('Design requires an inactive proposed, deferred, designed or ready item');
        invalidateVerification(item);
        delete item.deferral;
        if (item.design && designChanged(item.design, design)) reopenCodeConditions(item);
        item.design = {
          size: design.size,
          scope: design.scope,
          plan: design.plan,
          topic: design.topic,
          ...(design.brief !== undefined ? { brief: design.brief.trim() } : {}),
          ...(design.planContent !== undefined ? { planContent: design.planContent } : {}),
        };
        if (instruction !== null) {
          delete item.approval;
          item.authorizedBy = instruction.trim();
          item.status = 'ready';
        } else {
          item.approval = { id: randomUUID(), status: 'pending', requestedAt: now() };
          item.authorizedBy = null;
          item.status = 'designed';
        }
        item.verificationRevision = null;
        item.reason = reason;
        this.save(item);
        return item;
      })
      .immediate();
  }
  confirmDelegated(id: string, input: { condition: string; authorizedBy: string; by: string }): WorkItem {
    if (this.remote) {
      this.requireRemoteFeature('delegated-conditions');
      return this.remoteMutation('confirmDelegated', [id, input]);
    }
    return this.db
      .transaction(() => {
        required(input?.condition, 'condition');
        required(input.authorizedBy, 'authorizedBy');
        required(input.by, 'by');
        const { item } = this.get(id);
        rejectMainline(item, 'confirm');
        const condition = this.condition(item, input.condition);
        if (condition.check !== 'user') throw new Error(`${condition.id} is not a user condition`);
        if (condition.state !== 'open') throw new Error(`${condition.id} is already ${condition.state}`);
        if (!userConfirmable(item))
          throw new Error(`User conditions are confirmed once the code conditions pass; ${id} is ${item.status}`);
        if (!isDue(condition)) throw new Error(`${condition.id} cannot be confirmed before ${condition.notBefore}`);
        this.resolve(item, condition.id, {
          state: 'met',
          evidence: {
            text: 'Confirmed by the user',
            by: input.by,
            at: now(),
            revision: null,
            origin: { channel: 'delegated', authorizedBy: input.authorizedBy, by: input.by },
          },
        });
        item.reason = `Condition ${condition.id} confirmed by the user, recorded by ${input.by}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  relabelUserCondition(
    id: string,
    input: { condition: string; label: string; text: string; reason: string; by: string },
  ): WorkItem {
    if (this.remote) {
      this.requireRemoteFeature('relabel-user-condition');
      return this.remoteMutation('relabelUserCondition', [id, input]);
    }
    return this.db
      .transaction(() => {
        required(input?.condition, 'condition');
        required(input.reason, 'reason');
        required(input.by, 'by');
        const { item, executions } = this.get(id);
        rejectMainline(item, 'relabel');
        if (isTerminal(item.status)) throw new Error('A closed item keeps its conditions');
        if (executions.some((e) => e.status === 'running')) throw new Error('Finish the active execution first');
        const condition = this.condition(item, input.condition);
        if (condition.check !== 'user') throw new Error(`${condition.id} is not a user condition`);
        if (condition.state !== 'open') throw new Error(`${condition.id} is already ${condition.state}`);
        const wording = validUserConditionWording(input);
        this.resolve(item, condition.id, wording);
        item.reason = `Wording of ${condition.id} changed by ${input.by}: ${input.reason}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  waiveDelegated(id: string, input: { condition: string; authorizedBy: string; by: string; reason: string }): WorkItem {
    if (this.remote) {
      this.requireRemoteFeature('delegated-conditions');
      return this.remoteMutation('waiveDelegated', [id, input]);
    }
    return this.db
      .transaction(() => {
        required(input?.condition, 'condition');
        required(input.authorizedBy, 'authorizedBy');
        required(input.by, 'by');
        required(input.reason, 'reason');
        const { item, executions } = this.get(id);
        rejectMainline(item, 'waive');
        if (isTerminal(item.status)) throw new Error('A closed item keeps its conditions');
        if (executions.some((e) => e.status === 'running')) throw new Error('Finish the active execution first');
        const condition = this.condition(item, input.condition);
        if (condition.state !== 'open') throw new Error(`${condition.id} is already ${condition.state}`);
        this.resolve(item, condition.id, {
          state: 'waived',
          waiver: { reason: input.reason, by: input.by, at: now(), authorizedBy: input.authorizedBy },
        });
        item.reason = `Condition ${condition.id} waived by the user, recorded by ${input.by}: ${input.reason}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  unrecordDelegated(id: string, input: { condition: string; by: string; reason: string }): WorkItem {
    if (this.remote) {
      this.requireRemoteFeature('delegated-conditions');
      return this.remoteMutation('unrecordDelegated', [id, input]);
    }
    return this.db
      .transaction(() => {
        required(input?.condition, 'condition');
        required(input.by, 'by');
        required(input.reason, 'reason');
        const { item, executions } = this.get(id);
        rejectMainline(item, 'unrecord');
        if (isTerminal(item.status)) throw new Error('A closed item keeps its conditions');
        if (executions.some((e) => e.status === 'running')) throw new Error('Finish the active execution first');
        const condition = this.condition(item, input.condition);
        if (!delegatedRecord(condition))
          throw new Error(`${condition.id} was not recorded by an agent for the user; it cannot be undone`);
        item.acceptance = item.acceptance.map((entry) => {
          if (entry.id !== condition.id) return entry;
          const { evidence: _evidence, waiver: _waiver, ...rest } = entry;
          return { ...rest, state: 'open' };
        });
        item.reason = `Agent-recorded ${condition.state === 'met' ? 'confirmation' : 'waiver'} of ${condition.id} undone by ${input.by}: ${input.reason}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  decideApproval(
    id: string,
    requestId: string,
    decision: 'approved' | 'rejected',
    actor: string,
    reason = '',
    origin: NonNullable<WorkItemApproval['origin']> = { channel: 'website' },
  ): WorkItem {
    if (this.remote) throw new Error('Approval must be recorded by the authority Host');
    return this.db
      .transaction(() => {
        required(actor, 'actor');
        required(requestId, 'requestId');
        if (!['approved', 'rejected'].includes(decision)) throw new Error('Invalid approval decision');
        if (typeof reason !== 'string' || reason.length > 4000) throw new Error('Invalid approval reason');
        const { item, executions } = this.get(id);
        rejectMainline(item, 'approve');
        const approval = item.approval;
        if (!approval || approval.id !== requestId) throw new Error('Approval request changed');
        if (approval.status === decision) return item;
        if (
          approval.status !== 'pending' ||
          item.status !== 'designed' ||
          !item.design ||
          executions.some((e) => e.status === 'running')
        )
          throw new Error('Approval request is no longer pending');
        item.approval = {
          ...approval,
          status: decision,
          decidedAt: now(),
          decidedBy: actor,
          reason: reason.trim(),
          origin,
        };
        item.authorizedBy = decision === 'approved' ? actor : null;
        item.status = decision === 'approved' ? 'ready' : 'designed';
        item.reason = `${origin.channel} ${decision} by ${actor}${reason.trim() ? `: ${reason.trim()}` : ''}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  private lastApprovalDecision(id: string): 'approved' | 'rejected' | undefined {
    for (const row of materialize(this.storedHistory(id)).reverse()) {
      const status = row.snapshot?.approval?.status;
      if (status === 'approved' || status === 'rejected') return status;
    }
    return undefined;
  }
  private earlierInstructions(id: string): Set<string> {
    return new Set(
      materialize(this.storedHistory(id)).flatMap((row) => {
        const quoted = row.snapshot?.authorizedBy;
        return quoted ? [quoted.trim()] : [];
      }),
    );
  }
  approvals(processed = false): WorkItem[] {
    if (this.remote) return this.remoteQuery('approvals', [processed]);
    if (!processed)
      return this.candidates(PENDING_APPROVAL)
        .filter((item) => item.status === 'designed' && item.approval?.status === 'pending')
        .sort((a, b) => b.approval!.requestedAt.localeCompare(a.approval!.requestedAt) || byPriority(a, b));
    const decisions = new Map<string, WorkItem>();
    const rows = this.db.prepare('SELECT item_id AS itemId,payload FROM work_history ORDER BY rowid').all() as Array<{
      itemId: string;
      payload: string;
    }>;
    for (const { row } of materializedHistory(rows)) {
      const item = row.snapshot;
      if (item?.approval && item.approval.status !== 'pending' && !decisions.has(item.approval.id))
        decisions.set(item.approval.id, item);
    }
    return [...decisions.values()].sort((a, b) => b.approval!.decidedAt!.localeCompare(a.approval!.decidedAt!));
  }
  rewriteRevisions(
    id: string,
    rewrites: Array<{ from: string; to: string; tree: string }>,
    audit: Pick<RevisionRewrite, 'source' | 'mappingDigest' | 'approvedBy' | 'reason'>,
  ): WorkItem {
    if (this.remote) return this.remoteMutation('rewriteRevisions', [id, rewrites, audit]);
    return this.db
      .transaction(() => {
        if (audit?.source !== 'mapping-file' && audit?.source !== 'auto-pair')
          throw new Error('Invalid rewrite source');
        if (!/^[a-f0-9]{64}$/.test(audit.mappingDigest ?? ''))
          throw new Error('mappingDigest must be a SHA-256 digest');
        required(audit.approvedBy, 'approvedBy');
        required(audit.reason, 'reason');
        if (!Array.isArray(rewrites) || !rewrites.length) throw new Error('rewrites are required');
        const { item, executions } = this.get(id);
        if (isTerminal(item.status)) throw new Error('A closed item keeps its recorded revisions');
        if (executions.some((e) => e.status === 'running'))
          throw new Error('Finish or recover the active execution first');
        const at = now();
        let changed = false;
        for (const { from, to, tree } of rewrites) {
          revision(from);
          revision(to);
          revision(tree);
          if (from === to) throw new Error('A rewrite must change the revision');
          const fields = (['revision', 'verificationRevision'] as const).filter((field) => item[field] === from);
          if (!fields.length) {
            if (item.revisionRewrites?.some((rewrite) => rewrite.from === from && rewrite.to === to)) continue;
            throw new Error(`${id} does not record ${from}`);
          }
          for (const field of fields) item[field] = to;
          (item.revisionRewrites ??= []).push({ from, to, fields: [...fields], tree, ...audit, at });
          changed = true;
        }
        if (!changed) return item;
        item.reason = `Revisions rewritten (${audit.source}): ${audit.reason} Approved: ${audit.approvedBy}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  setVerificationTarget(id: string, sha: string, reason: string): WorkItem {
    if (this.remote) return this.remoteMutation('setVerificationTarget', [id, sha, reason]);
    return this.db
      .transaction(() => {
        revision(sha);
        required(reason, 'reason');
        const { item, executions } = this.get(id);
        rejectMainline(item, 'verification');
        const implemented = (e: WorkExecution) =>
          e.role === 'implementation' && !!e.report?.revision && rewrittenRevision(item, e.report.revision) === sha;
        if (executions.some((e) => implemented(e) && e.retraction) && !decisive(executions).some(implemented))
          throw new Error(`${sha} is only reported by a retracted implementation report`);
        const latest = decisive(executions).at(-1);
        const retryFailed =
          item.status === 'ready' &&
          latest?.role === 'verification' &&
          latest.status === 'completed' &&
          latest.report?.verdict === 'fail' &&
          rewrittenRevision(item, latest.report.revision) === sha &&
          sha === (item.verificationRevision ?? item.revision);
        if (
          (!reviewedStatuses.includes(item.status) && !retryFailed) ||
          !item.revision ||
          executions.some((e) => e.status === 'running')
        )
          throw new Error('Verification target requires submitted work with no running execution');
        if (sha === (item.verificationRevision ?? item.revision)) reopenCodeConditions(item);
        invalidateVerification(item);
        item.verificationRevision = sha;
        item.reason = reason;
        this.save(item);
        return item;
      })
      .immediate();
  }
  pause(id: string, input: Omit<WorkItemPause, 'since'>): WorkItem {
    if (this.remote) {
      this.requireRemoteFeature('conditions');
      return this.remoteMutation('pause', [id, input]);
    }
    return this.db
      .transaction(() => {
        if (!input || !pauseKinds.includes(input.kind)) throw new Error(`kind must be one of ${pauseKinds.join(', ')}`);
        required(input.reason, 'reason');
        required(input.by, 'by');
        const { item, executions } = this.get(id);
        rejectMainline(item, 'pause');
        if (isTerminal(item.status)) throw new Error('A closed item cannot be paused');
        if (item.pause) throw new Error(`${id} is already paused: ${item.pause.reason}`);
        if (input.kind === 'waiting-item') {
          required(input.item, 'item');
          if (input.item === id) throw new Error('An item cannot wait for itself');
          this.get(input.item);
        } else if (input.item !== undefined) throw new Error('item applies only to waiting-item');
        if (input.expectedBy !== undefined && !Number.isFinite(Date.parse(input.expectedBy)))
          throw new Error('expectedBy must be an ISO date');
        for (const execution of executions.filter((e) => e.status === 'running')) {
          execution.status = 'blocked';
          execution.finishedAt = now();
          execution.report = {
            summary: input.reason,
            changes: [],
            evidence: [],
            remaining: [input.reason],
            revision: item.revision,
            usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
          };
          this.saveExecution(execution);
        }
        item.pause = {
          kind: input.kind,
          reason: input.reason,
          since: now(),
          by: input.by,
          ...(input.item ? { item: input.item } : {}),
          ...(input.expectedBy ? { expectedBy: new Date(input.expectedBy).toISOString() } : {}),
        };
        item.reason = `Paused (${input.kind}): ${input.reason}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  unpause(id: string, reason: string): WorkItem {
    if (this.remote) {
      this.requireRemoteFeature('conditions');
      return this.remoteMutation('unpause', [id, reason]);
    }
    return this.db
      .transaction(() => {
        required(reason, 'reason');
        const { item } = this.get(id);
        if (!item.pause) throw new Error(`${id} is not paused`);
        delete item.pause;
        item.reason = reason;
        this.save(item);
        return item;
      })
      .immediate();
  }
  transition(
    id: string,
    status: ItemStatus,
    reason: string,
    authorizedBy?: string,
    withdrawal?: WithdrawalKind,
    revisitAt?: string,
  ): WorkItem {
    if (this.remote) {
      if (withdrawal !== undefined) this.requireRemoteFeature('conditions');
      if (status === 'deferred' || revisitAt !== undefined) this.requireRemoteFeature('stages-v2');
      return this.remoteMutation('transition', [id, status, reason, authorizedBy, withdrawal, revisitAt]);
    }
    return this.db
      .transaction(() => {
        required(reason, 'reason');
        if (!itemStatuses.includes(status)) throw new Error('Invalid status');
        const { item, executions } = this.get(id);
        if (item.kind === 'mainline') return this.transitionMainline(item, status, reason, authorizedBy);
        const submitted: ItemStatus[] = ['ready', ...reviewedStatuses];
        const allowed: Partial<Record<ItemStatus, ItemStatus[]>> = {
          proposed: ['designed', 'ready', 'deferred', 'withdrawn'],
          deferred: ['proposed', 'withdrawn'],
          designed: ['ready', 'withdrawn'],
          withdrawn: ['proposed'],
        };
        for (const stage of submitted) allowed[stage] = stage === 'ready' ? ['withdrawn'] : ['ready', 'withdrawn'];
        if (status === 'absorbed') throw new Error('Absorb an item with absorb and the item that takes it over');
        if (!allowed[item.status]?.includes(status)) throw new Error(`Cannot move ${item.status} to ${status}`);
        if (executions.some((e) => e.status === 'running'))
          throw new Error('Finish or recover the active execution first');
        if (revisitAt !== undefined && status !== 'deferred') throw new Error('revisitAt applies only to deferred');
        if (status === 'deferred') {
          if (!reason.trim()) throw new Error('Say why the item is deferred in reason');
          if (revisitAt !== undefined && !Number.isFinite(Date.parse(revisitAt)))
            throw new Error('revisitAt must be an ISO date');
          item.deferral = {
            reason: reason.trim(),
            at: now(),
            ...(revisitAt !== undefined ? { revisitAt: new Date(revisitAt).toISOString() } : {}),
          };
        } else delete item.deferral;
        if (status === 'ready') {
          if (!item.authorizedBy || item.approval?.status === 'pending' || item.approval?.status === 'rejected')
            throw new Error('Website approval is required');
          if (authorizedBy !== undefined && authorizedBy !== item.authorizedBy)
            throw new Error('Cannot replace an existing authorization from the command line');
          item.revision = null;
          item.integratedRevision = null;
          item.verificationRevision = null;
          invalidateVerification(item);
          reopenCodeConditions(item);
        }
        if (status === 'withdrawn') {
          if (withdrawal !== undefined && !withdrawalKinds.includes(withdrawal))
            throw new Error(`withdrawal must be one of ${withdrawalKinds.join(', ')}`);
          if (withdrawal === 'duplicate' && !this.list().some((other) => other.id !== id && reason.includes(other.id)))
            throw new Error('A duplicate withdrawal names the item it repeats, by its ID, in reason');
          if (withdrawal) item.withdrawal = { kind: withdrawal, reason, at: now() };
          delete item.pause;
        }
        if (status === 'proposed') {
          item.authorizedBy = null;
          delete item.approval;
          delete item.withdrawal;
        }
        item.status = status;
        item.reason = reason;
        this.save(item);
        if (status === 'withdrawn') this.liftChildren(item);
        return item;
      })
      .immediate();
  }
  eligible(role: WorkExecution['role']): WorkItem[] {
    if (this.remote) return this.remoteQuery('eligible', [role]);
    const items = this.list();
    const byId = new Map(items.map((item) => [item.id, item]));
    const executions = this.executionsByItem();
    const eligible = items.filter((item) => {
      if (item.kind === 'mainline' || item.pause) return false;
      const own = executions.get(item.id) ?? [];
      return (
        (role === 'implementation' ? item.status === 'ready' : item.status === 'awaiting-verification') &&
        isApproved(item) &&
        item.dependencies.every((id) => dependencySatisfied(byId, id)) &&
        !own.some((e) => e.status === 'running')
      );
    });
    return byMainlineRank(eligible, mainlineRanks(items));
  }
  mainlines(options: { all?: boolean } = {}): MainlineView {
    if (this.remote) return this.remoteQuery('mainlines', [options]);
    return buildMainlineView(this.list(), this.actionable(), {
      ...options,
      started: startedItems(this.executionsByItem()),
    });
  }
  groups(): GroupedView {
    if (this.remote) return this.remoteQuery('groups', []);
    return buildGroupedView(this.list(), this.actionable(), Date.now(), startedItems(this.executionsByItem()));
  }
  private actionable(): Map<string, WorkExecution['role']> {
    const actionable = new Map<string, WorkExecution['role']>();
    for (const role of ['verification', 'implementation'] as const)
      for (const item of this.eligible(role)) if (!actionable.has(item.id)) actionable.set(item.id, role);
    return actionable;
  }
  private mainlineTarget(id: string): WorkItem {
    const target = this.get(id).item;
    if (target.kind !== 'mainline') throw new Error(`${id} is not a mainline`);
    if (target.status === 'withdrawn') throw new Error(`${id} is a withdrawn mainline`);
    return target;
  }
  declareMainline(id: string, authorizedBy: string, reason: string): WorkItem {
    if (this.remote) return this.remoteMutation('declareMainline', [id, authorizedBy, reason]);
    return this.db
      .transaction(() => {
        required(authorizedBy, 'authorizedBy');
        required(reason, 'reason');
        const { item, executions } = this.get(id);
        if (item.kind === 'mainline') return item;
        if (isTerminal(item.status)) throw new Error('A closed item cannot become a mainline');
        if (executions.some((e) => e.status === 'running'))
          throw new Error('Finish or recover the active execution first');
        if (item.parent) throw new Error(`${id} hangs under ${item.parent}; make it a root first`);
        if (item.dependencies.length) throw new Error('A mainline has no dependencies; clear them first');
        const dependents = this.list().filter((other) => other.dependencies.includes(id));
        if (dependents.length)
          throw new Error(`Items depend on ${id}: ${dependents.map((other) => other.id).join(', ')}`);
        invalidateVerification(item);
        item.kind = 'mainline';
        item.status = 'ready';
        item.authorizedBy = authorizedBy;
        item.reason = reason;
        item.revision = null;
        item.verificationRevision = null;
        delete item.pause;
        this.save(item);
        return item;
      })
      .immediate();
  }
  rankMainline(id: string, rank: number, authorizedBy: string, reason: string): WorkItem {
    if (this.remote) return this.remoteMutation('rankMainline', [id, rank, authorizedBy, reason]);
    return this.db
      .transaction(() => {
        if (typeof authorizedBy !== 'string' || !authorizedBy.trim())
          throw new Error('Only the user ranks mainlines: authorizedBy with the user instruction is required');
        required(reason, 'reason');
        validRank(rank);
        const { item } = this.get(id);
        if (item.kind !== 'mainline') throw new Error(`${id} is not a mainline`);
        item.reason = `Rank ${item.rank ?? 'none'} -> ${rank}: ${reason}`;
        item.rank = rank;
        item.rankAuthorizedBy = authorizedBy;
        this.save(item);
        return item;
      })
      .immediate();
  }
  assignMainline(id: string, mainline: string | null, reason: string): WorkItem {
    if (this.remote) return this.remoteMutation('assignMainline', [id, mainline, reason]);
    return this.db
      .transaction(() => {
        if (mainline !== null) this.mainlineTarget(mainline);
        const { item } = this.get(id);
        if (mainline !== null && item.mainline === mainline) return item;
        return this.setParent(id, mainline, reason);
      })
      .immediate();
  }
  checkIn(input: { machine: string }): WorkDesk[] {
    if (this.remote) {
      this.requireRemoteFeature('desks');
      return this.remoteMutation('checkIn', [input]);
    }
    return this.db.transaction(() => checkInDesk(this.db, input, now())).immediate();
  }
  updateDesk(id: string, change: DeskChange): WorkDesk {
    if (this.remote) {
      this.requireRemoteFeature('desks');
      return this.remoteMutation('updateDesk', [id, change]);
    }
    return this.db.transaction(() => changeDesk(this.db, id, change)).immediate();
  }
  desks(): WorkDesk[] {
    if (this.remote) return this.remoteQuery('desks', []);
    return listDesks(this.db);
  }
  office(): OfficeView {
    if (this.remote) return this.remoteQuery('office', []);
    const running = this.executions({ status: 'running' });
    const titles = new Map<string, string>();
    for (const execution of running)
      if (!titles.has(execution.itemId)) titles.set(execution.itemId, this.get(execution.itemId).item.title);
    return officeView(this.db, running, (id) => titles.get(id) ?? id, Date.now(), localMachineName());
  }
  events(after = 0, limit = 200): WorkEvent[] {
    if (this.remote) return this.remoteQuery('events', [after, limit]);
    return readEvents(this.db, after, limit);
  }
  async officeAsync(): Promise<OfficeView> {
    if (this.remote) return this.remoteQueryAsync('office', []);
    return this.office();
  }
  async eventsAsync(after = 0, limit = 200): Promise<WorkEvent[]> {
    if (this.remote) return this.remoteQueryAsync('events', [after, limit]);
    return this.events(after, limit);
  }
  setParent(id: string, parent: string | null, reason: string): WorkItem {
    if (this.remote) {
      this.requireRemoteFeature('parent-tree');
      return this.remoteMutation('setParent', [id, parent, reason]);
    }
    return this.db
      .transaction(() => {
        required(reason, 'reason');
        const { item } = this.get(id);
        if (parent !== null) this.checkParent(item, parent);
        if ((item.parent ?? null) === parent) return item;
        if (parent) item.parent = parent;
        else delete item.parent;
        item.reason = reason;
        this.save(item);
        return this.get(id).item;
      })
      .immediate();
  }
  closeParent(
    id: string,
    input: { children: 'keep' | 'withdraw' | 'move'; moveTo?: string; by: string },
  ): WorkItemDetail {
    if (this.remote) {
      this.requireRemoteFeature('parent-tree');
      return this.remoteMutation('closeParent', [id, input]);
    }
    return this.db
      .transaction(() => {
        required(input?.by, 'by');
        const { item } = this.get(id);
        if (item.kind !== 'mainline') throw new Error(`${id} is not a mainline; its own work closes it`);
        if (item.status !== 'ready') throw new Error(`${id} is ${item.status}`);
        const open = this.openDescendants(id);
        if (open.length && input.children === 'withdraw') {
          for (const child of open)
            this.transition(
              child.id,
              'withdrawn',
              `Withdrawn with ${id} when ${input.by} closed it on the website`,
              undefined,
              'abandoned',
            );
        } else if (open.length && input.children === 'move') {
          required(input.moveTo, 'moveTo');
          const openIds = new Set(open.map((child) => child.id));
          for (const child of open.filter((entry) => !entry.parent || !openIds.has(entry.parent)))
            this.setParent(
              child.id,
              input.moveTo!,
              `Moved to ${input.moveTo} when ${input.by} closed ${id} on the website`,
            );
        }
        this.transitionMainline(
          this.get(id).item,
          'done',
          `Closed by ${input.by} on the website`,
          `Closed by ${input.by} on the website`,
        );
        return this.get(id);
      })
      .immediate();
  }
  parentMigration(): { pending: number; migratedAt: string | null } {
    if (this.remote) {
      this.requireRemoteFeature('parent-tree');
      return this.remoteQuery('parentMigration', []);
    }
    const recorded = this.db.prepare('SELECT value FROM work_metadata WHERE key=?').get(PARENT_TREE_KEY) as
      { value: string } | undefined;
    const pending = (this.db.prepare('SELECT payload FROM work_items').all() as { payload: string }[]).filter(
      (row) => 'mainline' in (JSON.parse(row.payload) as object),
    ).length;
    return { pending, migratedAt: recorded ? (JSON.parse(recorded.value) as { at: string }).at : null };
  }
  migrateParents(input: { approvedBy: string }): ReturnType<WorkStore['parentMigration']> & {
    moved: number;
    backupPath: string | null;
  } {
    if (this.remote) {
      this.requireRemoteFeature('parent-tree');
      return this.remoteMutation('migrateParents', [input]);
    }
    return this.db
      .transaction(() => {
        required(input?.approvedBy, 'approvedBy');
        const plan = this.parentMigration();
        if (!plan.pending) return { ...plan, moved: 0, backupPath: null };
        const backupPath = backupSnapshot(this.file, snapshotDatabase(this.db, true));
        const at = now();
        let moved = 0;
        for (const row of this.db.prepare('SELECT payload FROM work_items ORDER BY rowid').all() as {
          payload: string;
        }[]) {
          const raw = JSON.parse(row.payload) as WorkItem;
          if (!('mainline' in raw)) continue;
          const item = treeShape(raw);
          this.appendHistory(item, {
            at,
            from: raw.status,
            to: raw.status,
            reason: 'Parent tree migration: the mainline became the parent',
          });
          this.db.prepare('UPDATE work_items SET payload=? WHERE id=?').run(JSON.stringify(item), item.id);
          moved += 1;
        }
        this.db
          .prepare('INSERT OR REPLACE INTO work_metadata(key,value) VALUES (?,?)')
          .run(PARENT_TREE_KEY, JSON.stringify({ at, approvedBy: input.approvedBy, moved, backupPath }));
        return { pending: 0, migratedAt: at, moved, backupPath };
      })
      .immediate();
  }
  revertParentMigration(input: { approvedBy: string }): { restored: number; backupPath: string } {
    if (this.remote) {
      this.requireRemoteFeature('parent-tree');
      return this.remoteMutation('revertParentMigration', [input]);
    }
    return this.db
      .transaction(() => {
        required(input?.approvedBy, 'approvedBy');
        const backupPath = backupSnapshot(this.file, snapshotDatabase(this.db, true));
        const rows = (
          this.db.prepare('SELECT payload FROM work_items ORDER BY rowid').all() as { payload: string }[]
        ).map((row) => JSON.parse(row.payload) as WorkItem);
        const nodes = new Map(
          rows.map((raw): [string, TreeNode] => [
            raw.id,
            { id: raw.id, kind: raw.kind, status: raw.status, parent: storedParent(raw) },
          ]),
        );
        const at = now();
        let restored = 0;
        for (const raw of rows) {
          const root = rootMainline(nodes.get(raw.id)!, (id) => nodes.get(id));
          const marked = raw as WorkItem & { revertedMainline?: string };
          if (!root || (raw.mainline === root && marked.revertedMainline === root)) continue;
          const item = { ...raw, mainline: root, revertedMainline: root };
          this.appendHistory(item, { at, from: raw.status, to: raw.status, reason: 'Parent tree migration reverted' });
          this.db.prepare('UPDATE work_items SET payload=? WHERE id=?').run(JSON.stringify(item), item.id);
          restored += 1;
        }
        this.db
          .prepare('INSERT OR REPLACE INTO work_metadata(key,value) VALUES (?,?)')
          .run(`${PARENT_TREE_KEY}-revert`, JSON.stringify({ at, approvedBy: input.approvedBy, restored, backupPath }));
        return { restored, backupPath };
      })
      .immediate();
  }
  classify(id: string, input: WorkItemClassification, reason: string): WorkItem {
    if (this.remote) {
      if (input?.review?.basis !== undefined) this.requireRemoteFeature('classification', 'review-basis');
      else this.requireRemoteFeature('classification');
      return this.remoteMutation('classify', [id, input, reason]);
    }
    return this.db
      .transaction(() => {
        required(reason, 'reason');
        if (!input || typeof input !== 'object') throw new Error('classify needs moduleKey, scope or review');
        const fields = (['moduleKey', 'scope', 'review'] as const).filter((field) => input[field] !== undefined);
        if (!fields.length) throw new Error('classify needs moduleKey, scope or review');
        const { item } = this.get(id);
        if (item.kind === 'mainline' && (input.scope !== undefined || input.review !== undefined))
          throw new Error('A mainline takes no scope or review; classify its items');
        if (input.moduleKey !== undefined) {
          if (input.moduleKey === null) delete item.moduleKey;
          else {
            if (typeof input.moduleKey !== 'string' || !MODULE_KEY_PATTERN.test(input.moduleKey))
              throw new Error('moduleKey must be a module handbook slug such as development-workflow');
            item.moduleKey = input.moduleKey;
          }
        }
        if (input.scope !== undefined) {
          if (input.scope === null) delete item.scope;
          else {
            if (!itemScopes.includes(input.scope)) throw new Error(`scope must be one of ${itemScopes.join(', ')}`);
            item.scope = input.scope;
          }
        }
        if (input.review !== undefined) {
          if (input.review === null) delete item.review;
          else item.review = this.validReview(id, input.review);
        }
        item.reason = `Classify ${fields.join(', ')}: ${reason}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  private validReview(id: string, review: NonNullable<WorkItemClassification['review']>): WorkItemReview {
    if (!review || typeof review !== 'object') throw new Error('review must be an object or null');
    if (!reviewVerdicts.includes(review.verdict))
      throw new Error(`review.verdict must be one of ${reviewVerdicts.join(', ')}`);
    required(review.summary, 'review.summary');
    strings(review.evidence, 'review.evidence', true);
    if (review.verdict === 'duplicate-candidate') {
      required(review.duplicateOf, 'review.duplicateOf');
      if (review.duplicateOf === id) throw new Error('An item cannot duplicate itself');
      this.get(review.duplicateOf);
    } else if (review.duplicateOf !== undefined)
      throw new Error('review.duplicateOf applies only to duplicate-candidate');
    let basis: WorkItemReviewBasis | undefined;
    if (review.basis !== undefined) {
      if (review.verdict !== 'stale') throw new Error('review.basis applies only to stale');
      if (!review.basis || typeof review.basis !== 'object') throw new Error('review.basis must be an object');
      required(review.basis.symptom, 'review.basis.symptom');
      required(review.basis.origin, 'review.basis.origin');
      required(review.basis.fix, 'review.basis.fix');
      basis = { symptom: review.basis.symptom, origin: review.basis.origin, fix: review.basis.fix };
    }
    const revisionValue = review.revision ?? null;
    if (revisionValue !== null) revision(revisionValue);
    if (!review.reviewer || typeof review.reviewer !== 'object') throw new Error('review.reviewer is required');
    required(review.reviewer.agent, 'review.reviewer.agent');
    required(review.reviewer.session, 'review.reviewer.session');
    if (!this.issuedSession(review.reviewer.session))
      throw new Error(`Session ${review.reviewer.session} was not issued by session-start`);
    return {
      verdict: review.verdict,
      summary: review.summary,
      evidence: review.evidence,
      ...(review.duplicateOf ? { duplicateOf: review.duplicateOf } : {}),
      ...(basis ? { basis } : {}),
      revision: revisionValue,
      reviewedAt: now(),
      reviewer: { agent: review.reviewer.agent, session: review.reviewer.session },
    };
  }
  private transitionMainline(item: WorkItem, status: ItemStatus, reason: string, authorizedBy?: string): WorkItem {
    const allowed: Partial<Record<ItemStatus, ItemStatus[]>> = {
      ready: ['done', 'withdrawn'],
      done: ['ready'],
      withdrawn: ['ready'],
    };
    if (!allowed[item.status]?.includes(status)) throw new Error(`Cannot move mainline ${item.status} to ${status}`);
    if (typeof authorizedBy !== 'string' || !authorizedBy.trim())
      throw new Error('Only the user closes or reopens mainlines: authorizedBy is required');
    if (status === 'done') {
      const open = this.openDescendants(item.id);
      if (open.length)
        throw new Error(
          `${item.id} still has open child items: ${open.map((child) => child.id).join(', ')}; withdraw them or move them under another item first`,
        );
    }
    item.status = status;
    item.authorizedBy = authorizedBy;
    item.reason = reason;
    this.save(item);
    if (status === 'withdrawn') this.liftChildren(item);
    return item;
  }
  private openDescendants(id: string): WorkItem[] {
    const items = this.list();
    const byId = new Map(items.map((item) => [item.id, item]));
    const depth = (item: WorkItem) => depthOf(item.id, (other) => byId.get(other)?.parent);
    return descendantsOf(id, childrenIndex(items))
      .filter((item) => !isClosedStatus(item.status))
      .sort((a, b) => depth(b) - depth(a));
  }
  private liftChildren(item: WorkItem): void {
    for (const child of this.list().filter((other) => other.parent === item.id && !isClosedStatus(other.status))) {
      if (item.parent) child.parent = item.parent;
      else delete child.parent;
      child.reason = `Moved up to ${item.parent ?? 'the top level'} because ${item.id} was ${item.status}`;
      this.save(child);
    }
  }
  private checkParent(item: Pick<WorkItem, 'id' | 'kind'>, parent: string): void {
    required(parent, 'parent');
    const items = this.list();
    const target = items.find((other) => other.id === parent);
    if (!target) throw new Error(`Unknown work item: ${parent}`);
    const problem = parentProblem(item, target, items);
    if (problem) throw new Error(problem);
  }
  claim(input: {
    itemId: string;
    role: WorkExecution['role'];
    agent: string;
    session: string;
    topic: string;
    worktree: string;
    minutes?: number;
    machine?: string;
  }): WorkExecution {
    if (this.remote) return this.remoteMutation('claim', [input]);
    return this.db
      .transaction(() => {
        for (const field of ['agent', 'session', 'topic', 'worktree'] as const) required(input[field], field);
        if (!['implementation', 'verification'].includes(input.role)) throw new Error('Invalid execution role');
        const minutes = input.minutes ?? (input.role === 'implementation' ? 120 : 60);
        if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 240) throw new Error('Invalid execution budget');
        if (!this.issuedSession(input.session))
          throw new Error(
            `Session ${input.session} was not issued by session-start; run \`pnpm workflow session-start --json\` and use details.session.id`,
          );
        const { item, executions } = this.get(input.itemId);
        const rework =
          input.role === 'implementation' &&
          item.status === 'awaiting-verification' &&
          isApproved(item) &&
          !item.pause &&
          !executions.some((e) => e.status === 'running') &&
          item.dependencies.every((dependency) =>
            dependencySatisfied(new Map(this.list().map((i) => [i.id, i])), dependency),
          );
        if (!rework && !this.eligible(input.role).some((i) => i.id === item.id))
          throw new Error('Item is not eligible or already claimed');
        if (
          input.role === 'verification' &&
          executions.some((e) => e.role === 'implementation' && shareIdentity(e, input))
        )
          throw new Error('Verification must use an independent agent and session');
        const { count } = this.db
          .prepare('SELECT COUNT(*) AS count FROM work_history WHERE item_id=?')
          .get(item.id) as { count: number };
        const { tokenBudget: _ignored, ...fields } = input as typeof input & { tokenBudget?: unknown };
        if (fields.machine !== undefined) validMachine(fields.machine);
        const startedAt = now();
        const desk =
          input.role === 'implementation'
            ? deskForStart(this.db, { machine: fields.machine ?? null, agent: input.agent }, startedAt)
            : undefined;
        const execution: WorkExecution = {
          ...fields,
          ...(desk ? { desk } : {}),
          itemAt: { seq: count + 1, verificationEpoch: item.verificationEpoch ?? 0 },
          id: randomUUID(),
          status: 'running',
          startedAt,
          deadline: new Date(Date.parse(startedAt) + minutes * 60_000).toISOString(),
          finishedAt: null,
          report: null,
          archive: { status: 'pending', reference: null, error: null },
        };
        this.saveExecution(execution);
        this.save(item);
        return execution;
      })
      .immediate();
  }
  finish(executionId: string, report: ExecutionReport, blocked = false): WorkItemDetail {
    if (this.remote) return this.remoteMutation('finish', [executionId, report, blocked]);
    return this.db
      .transaction(() => {
        const execution = this.execution(executionId);
        const { item, executions } = this.get(execution.itemId);
        if (execution.status === 'expired') {
          const claimedSince = executions.some(
            (e) => e.id !== execution.id && Date.parse(e.startedAt) >= Date.parse(execution.startedAt),
          );
          const waiting = execution.role === 'implementation' ? 'ready' : 'awaiting-verification';
          if (claimedSince || item.status !== waiting)
            throw new Error('Execution expired and the item has been claimed or moved on since; claim it again');
        } else if (execution.status !== 'running') throw new Error('Execution is no longer running');
        required(report.summary, 'summary');
        strings(report.changes, 'changes');
        strings(report.evidence, 'evidence', !blocked);
        strings(report.remaining, 'remaining');
        if (report.followUps !== undefined) strings(report.followUps, 'followUps');
        if (
          !report.usage ||
          ['inputTokens', 'cachedTokens', 'outputTokens'].some((key) => {
            const value = report.usage[key as keyof typeof report.usage];
            return value !== null && (!Number.isInteger(value) || value < 0);
          })
        )
          throw new Error('Usage fields must be nonnegative integers or null');
        const late = execution.status === 'expired' || Date.now() > Date.parse(execution.deadline);
        if (
          report.partial !== undefined &&
          (execution.role !== 'implementation' || typeof report.partial !== 'boolean')
        )
          throw new Error('partial applies only to implementation reports');
        if (report.conditions !== undefined && execution.role !== 'verification')
          throw new Error('conditions apply only to verification reports');
        if (blocked) {
          item.pause = {
            kind: 'waiting-external',
            reason: report.summary,
            since: now(),
            by: execution.agent,
          };
        } else if (execution.role === 'verification') {
          revision(report.revision);
          if (report.revision !== (item.verificationRevision ?? item.revision))
            throw new Error('Verification revision differs from the verification target');
          if (this.recordVerification(item, execution, report) === 'fail' && !item.pause) {
            const design = this.designMark(item);
            const failed = executions.filter(
              (e) =>
                e.id !== execution.id &&
                e.role === 'verification' &&
                e.status === 'completed' &&
                !e.retraction &&
                e.report?.verdict === 'fail' &&
                this.designMarkAt(e) === design,
            ).length;
            if (failed + 1 >= VERIFICATION_ROUNDS)
              item.pause = {
                kind: 'waiting-user',
                reason: VERIFICATION_LIMIT_REASON,
                since: now(),
                by: execution.agent,
              };
          }
        } else if (report.partial) {
          if (!report.remaining.length) throw new Error('A partial report lists the remaining work in remaining');
          if (report.revision !== null) revision(report.revision);
        } else {
          revision(report.revision);
          invalidateVerification(item);
          item.revision = report.revision;
          item.verificationRevision = report.revision;
        }
        item.reason = late ? `Reported after the deadline ${execution.deadline}. ${report.summary}` : report.summary;
        execution.report = report;
        execution.finishedAt = now();
        if (late) execution.late = true;
        execution.status = blocked ? 'blocked' : 'completed';
        this.saveExecution(execution);
        this.save(item);
        return this.get(item.id);
      })
      .immediate();
  }
  complete(
    id: string,
    integratedRevision: string,
    _observationEvidence?: string[],
    integration?: {
      reviewedRevision: string;
      reviewedTree: string;
      integratedTree: string;
      match?: 'tree' | 'patch';
    } | null,
    proposal?: { path: string; handoffTo?: string } | null,
  ): WorkItem {
    if (this.remote) {
      this.requireRemoteFeature('stages-v2');
      if (integration?.match === 'patch') this.requireRemoteFeature('patch-integration');
      return this.remoteMutation('complete', [id, integratedRevision, _observationEvidence, integration, proposal]);
    }
    return this.db
      .transaction(() => {
        revision(integratedRevision);
        const { item, executions } = this.get(id);
        rejectMainline(item, 'close');
        const same =
          item.integratedRevision === integratedRevision ||
          (!!integration && integration.reviewedRevision === (item.verificationRevision ?? item.revision));
        if (item.status === 'done' && same) return item;
        if (item.status === 'follow-up' && item.integratedRevision && same) {
          if (openConditions(item, 'production').length || openConditions(item, 'user').length) return item;
          item.status = 'done';
          item.reason = 'Every condition resolved and the commit is integrated';
          this.save(item);
          return item;
        }
        const latest = decisive(executions)
          .filter((e) => e.role === 'verification')
          .at(-1);
        const target = item.verificationRevision ?? item.revision;
        if (integration) {
          revision(integration.reviewedRevision);
          revision(integration.reviewedTree);
          revision(integration.integratedTree);
          if (integration.match !== undefined && integration.match !== 'tree' && integration.match !== 'patch')
            throw new Error('Integration match must be tree or patch');
          const patch = integration.match === 'patch';
          if (
            integration.reviewedRevision !== target ||
            (!patch && integration.reviewedTree !== integration.integratedTree)
          )
            throw new Error('Integration must preserve the independently reviewed Git tree');
        }
        if (item.status !== 'awaiting-integration')
          throw new Error(
            `Completion requires independent passing verification and every code condition met, transferred or waived; ${id} is ${item.status}`,
          );
        const pass = decisive(executions)
          .filter(
            (e) =>
              e.role === 'verification' &&
              e.status === 'completed' &&
              e.report?.verdict === 'pass' &&
              rewrittenRevision(item, e.report.revision) === target,
          )
          .at(-1);
        const codeMet = item.acceptance.some((c) => c.check === 'code' && c.state === 'met');
        if (
          (integratedRevision !== target && !integration) ||
          (codeMet && (!pass || executions.some((e) => e.role === 'implementation' && shareIdentity(e, pass))))
        )
          throw new Error('Completion requires independent passing verification of the integrated revision');
        if (proposal) {
          if (!/^docs\/proposals\/[^/]+\.md$/.test(proposal.path)) throw new Error('Invalid proposal path');
          const items = this.list();
          const handoffTo = proposal.handoffTo;
          if (handoffTo !== undefined) {
            const target = items.find((candidate) => candidate.id === handoffTo);
            if (!target || target.id === id || isTerminal(target.status))
              throw new Error('Proposal handoff needs another open item');
          }
          const referencedBy = proposalReferences(items, proposal.path, id);
          item.proposalRetained = { path: proposal.path, referencedBy, ...(handoffTo ? { handoffTo } : {}) };
        }
        item.integratedRevision = integratedRevision;
        if (integration)
          item.integrationVerification = {
            reviewedRevision: integration.reviewedRevision,
            tree: integration.reviewedTree,
            ...(integration.match === 'patch'
              ? { match: 'patch' as const, integratedTree: integration.integratedTree }
              : {}),
          };
        item.reason = latest?.report?.summary ?? 'Every code condition resolved and the commit is in main';
        this.save(item);
        return item;
      })
      .immediate();
  }
  recoverExpired(): string[] {
    if (this.remote) return this.remoteMutation('recoverExpired', []);
    return this.db
      .transaction(() => {
        const recovered: string[] = [];
        const running = (
          this.db.prepare("SELECT payload FROM work_executions WHERE status='running'").all() as { payload: string }[]
        ).map((row) => JSON.parse(row.payload) as WorkExecution);
        for (const execution of running) {
          if (Date.parse(execution.deadline) > Date.now()) continue;
          const row = this.db.prepare('SELECT payload FROM work_items WHERE id=?').get(execution.itemId) as {
            payload: string;
          };
          const item = this.read(JSON.parse(row.payload) as WorkItem);
          execution.status = 'expired';
          execution.expiredAt = now();
          item.reason = `The ${execution.role} execution ${execution.id} passed its deadline ${execution.deadline} without a report. Its owner may still report late until the item is claimed again; check its checkout before claiming.`;
          this.saveExecution(execution);
          this.save(item);
          recovered.push(execution.id);
        }
        return recovered;
      })
      .immediate();
  }
  extendExecution(executionId: string, input: { minutes: number; reason: string; session: string }): WorkExecution {
    if (this.remote) return this.remoteMutation('extendExecution', [executionId, input]);
    return this.db
      .transaction(() => {
        required(input?.reason, 'reason');
        required(input.session, 'session');
        const execution = this.execution(executionId);
        if (execution.status !== 'running') throw new Error('Only a running execution can be extended');
        if (!identities(execution, 'session').includes(input.session))
          throw new Error("Only the execution's own session can extend it");
        if (!Number.isFinite(input.minutes) || input.minutes <= 0 || input.minutes > 240)
          throw new Error('minutes must be between 1 and 240');
        const from = execution.deadline;
        const to = new Date(Math.max(Date.now(), Date.parse(from)) + input.minutes * 60000).toISOString();
        if (Date.parse(to) - Date.parse(execution.startedAt) > 24 * 3600000)
          throw new Error('An execution lasts at most 24 hours; report what is done and claim again');
        execution.deadline = to;
        (execution.extensions ??= []).push({ from, to, reason: input.reason, at: now() });
        this.saveExecution(execution);
        return execution;
      })
      .immediate();
  }
  retractExecution(executionId: string, input: { reason: string; by: string }): WorkItemDetail {
    if (this.remote) return this.remoteMutation('retractExecution', [executionId, input]);
    return this.db
      .transaction(() => {
        required(input?.reason, 'reason');
        required(input.by, 'by');
        const execution = this.execution(executionId);
        if (execution.status === 'running') throw new Error('Finish the execution before retracting its report');
        if (!execution.report) throw new Error('Only a reported execution can be retracted');
        if (execution.retraction) throw new Error('This report is already retracted');
        const { item, executions } = this.get(execution.itemId);
        if (executions.some((e) => e.status === 'running')) throw new Error('Finish the active execution first');
        execution.retraction = { reason: input.reason, by: input.by, at: now() };
        execution.archive = { status: 'pending', reference: execution.archive.reference, error: null };
        const target = item.verificationRevision ?? item.revision;
        const reported = rewrittenRevision(item, execution.report.revision);
        if (!isTerminal(item.status)) {
          if (
            execution.role === 'implementation' &&
            reported &&
            (reported === item.revision || reported === item.verificationRevision)
          ) {
            invalidateVerification(item);
            reopenCodeConditions(item);
            item.revision = null;
            item.verificationRevision = null;
          } else if (
            execution.role === 'verification' &&
            !!target &&
            reported === target &&
            execution.report.verdict === 'pass'
          ) {
            invalidateVerification(item);
            reopenCodeConditions(item);
          }
        }
        item.reason = `Report of execution ${execution.id} retracted by ${input.by}: ${input.reason}`;
        this.saveExecution(execution);
        this.save(item);
        return this.get(item.id);
      })
      .immediate();
  }
  private recordVerification(item: WorkItem, execution: WorkExecution, report: ExecutionReport): 'pass' | 'fail' {
    const open = pendingCode(item);
    let results: Array<{ id: string; met: boolean; evidence: string; carried?: boolean }>;
    if (report.conditions !== undefined) {
      if (!Array.isArray(report.conditions)) throw new Error('conditions must be an array');
      const ids = report.conditions.map((result) => result?.id);
      if (new Set(ids).size !== ids.length || ids.length !== open.length || open.some((c) => !ids.includes(c.id)))
        throw new Error(
          `Report one result for each code condition not yet recorded for this target: ${open.map((c) => c.id).join(', ')}`,
        );
      for (const result of report.conditions) {
        if (typeof result.met !== 'boolean') throw new Error(`${result.id}: met must be true or false`);
        required(result.evidence, `${result.id} evidence`);
        if (result.carried !== undefined) {
          const earlier = open.find((condition) => condition.id === result.id)!;
          if (result.carried !== true || !result.met || earlier.state !== 'met' || !earlier.evidence?.revision)
            throw new Error(
              `${result.id}: only a result met on an earlier commit can be carried over, with met true and the reason the change does not affect it`,
            );
        }
      }
      const verdict = report.conditions.every((result) => result.met) ? 'pass' : 'fail';
      if (report.verdict !== undefined && report.verdict !== verdict)
        throw new Error(`verdict ${report.verdict} contradicts the condition results, which amount to ${verdict}`);
      report.verdict = verdict;
      results = report.conditions;
    } else {
      if (!['pass', 'fail'].includes(report.verdict ?? '')) throw new Error('Verification verdict required');
      if (report.verdict === 'pass') {
        strings(report.acceptanceEvidence, 'acceptanceEvidence', true);
        if (report.acceptanceEvidence.length !== open.length)
          throw new Error('Each acceptance condition needs evidence and no remaining work');
      }
      results =
        report.verdict === 'pass'
          ? open.map((condition, index) => ({
              id: condition.id,
              met: true,
              evidence: report.acceptanceEvidence![index],
            }))
          : [];
    }
    if (report.verdict === 'pass' && report.remaining.length)
      throw new Error('Each acceptance condition needs evidence and no remaining work');
    if (report.verdict === 'fail') {
      const failed = report.conditions
        ? new Set(report.conditions.filter((result) => !result.met).map((result) => result.id))
        : new Set(open.map((condition) => condition.id));
      item.acceptance = item.acceptance.map((condition) => {
        if (!failed.has(condition.id) || condition.state !== 'met') return condition;
        const { evidence: _evidence, ...rest } = condition;
        return { ...rest, state: 'open' };
      });
    }
    if (report.verdict === 'pass') {
      const by = `${execution.agent} (${execution.session})`;
      const at = now();
      item.acceptance = item.acceptance.map((condition) => {
        const result = results.find((entry) => entry.id === condition.id);
        if (!result) return condition;
        const carriedFrom = result.carried
          ? (condition.evidence?.carriedFrom ?? condition.evidence?.revision ?? undefined)
          : undefined;
        return {
          ...condition,
          state: 'met',
          evidence: {
            text: result.evidence,
            by,
            at,
            revision: report.revision,
            ...(carriedFrom ? { carriedFrom } : {}),
          },
        };
      });
    }
    return report.verdict!;
  }
  private condition(item: WorkItem, id: string): AcceptanceCondition {
    const condition = item.acceptance.find((entry) => entry.id === id);
    if (!condition) throw new Error(`${item.id} has no condition ${id}`);
    return condition;
  }
  private resolve(item: WorkItem, id: string, change: Partial<AcceptanceCondition>): void {
    item.acceptance = item.acceptance.map((condition) =>
      condition.id === id ? { ...condition, ...change } : condition,
    );
  }
  recordCondition(id: string, input: { condition: string; evidence: string; via?: string; by: string }): WorkItem {
    if (this.remote) {
      this.requireRemoteFeature('conditions');
      return this.remoteMutation('recordCondition', [id, input]);
    }
    return this.db
      .transaction(() => {
        required(input?.condition, 'condition');
        required(input.evidence, 'evidence');
        required(input.by, 'by');
        const { item } = this.get(id);
        rejectMainline(item, 'record');
        const condition = this.condition(item, input.condition);
        if (condition.check === 'user')
          throw new Error('Only the user confirms a user condition, on the website or in Telegram admin');
        if (condition.check === 'code') throw new Error('Code conditions are recorded by the independent verifier');
        if (condition.state !== 'open') throw new Error(`${condition.id} is already ${condition.state}`);
        if (item.status !== 'follow-up')
          throw new Error(
            `Production conditions are recorded once the verified commit is integrated; ${id} is ${item.status}`,
          );
        if (!isDue(condition)) throw new Error(`${condition.id} cannot be recorded before ${condition.notBefore}`);
        if (condition.via && input.via !== undefined && input.via !== condition.via)
          throw new Error(`${condition.id} is checked through ${condition.via}`);
        const via = condition.via ?? input.via;
        if (!via?.trim()) throw new Error('via is required: the read-only interface the check used');
        this.resolve(item, condition.id, {
          state: 'met',
          ...(condition.via ? {} : { via }),
          evidence: { text: input.evidence, by: input.by, at: now(), revision: null, via },
        });
        item.reason = `Production condition ${condition.id} recorded by ${input.by}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  confirmCondition(
    id: string,
    conditionId: string,
    actor: string,
    origin: NonNullable<WorkItemApproval['origin']> = { channel: 'website' },
  ): WorkItem {
    if (this.remote) throw new Error('User confirmation must be recorded by the authority Host');
    return this.db
      .transaction(() => {
        required(actor, 'actor');
        const { item } = this.get(id);
        rejectMainline(item, 'confirm');
        const condition = this.condition(item, conditionId);
        if (condition.check !== 'user') throw new Error(`${conditionId} is not a user condition`);
        if (condition.state === 'met') return item;
        if (condition.state !== 'open') throw new Error(`${conditionId} is already ${condition.state}`);
        if (!userConfirmable(item))
          throw new Error(`User conditions are confirmed once the code conditions pass; ${id} is ${item.status}`);
        if (!isDue(condition)) throw new Error(`${conditionId} cannot be confirmed before ${condition.notBefore}`);
        this.resolve(item, conditionId, {
          state: 'met',
          evidence: { text: 'Confirmed by the user', by: actor, at: now(), revision: null, origin },
        });
        item.reason = `${origin.channel} confirmation of ${conditionId} by ${actor}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  waiveCondition(id: string, conditionId: string, actor: string, reason: string): WorkItem {
    if (this.remote) throw new Error('A waiver must be recorded by the authority Host');
    return this.db
      .transaction(() => {
        required(actor, 'actor');
        required(reason, 'reason');
        const { item, executions } = this.get(id);
        rejectMainline(item, 'waive');
        if (isTerminal(item.status)) throw new Error('A closed item keeps its conditions');
        if (executions.some((e) => e.status === 'running')) throw new Error('Finish the active execution first');
        const condition = this.condition(item, conditionId);
        if (condition.state !== 'open') throw new Error(`${conditionId} is already ${condition.state}`);
        this.resolve(item, conditionId, { state: 'waived', waiver: { reason, by: actor, at: now() } });
        item.reason = `Condition ${conditionId} waived by ${actor}: ${reason}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  transferCondition(id: string, input: { condition: string; to: string; reason: string; by: string }): WorkItem {
    if (this.remote) {
      this.requireRemoteFeature('conditions');
      return this.remoteMutation('transferCondition', [id, input]);
    }
    return this.db
      .transaction(() => {
        required(input?.condition, 'condition');
        required(input.reason, 'reason');
        required(input.by, 'by');
        const { item, executions } = this.get(id);
        rejectMainline(item, 'transfer');
        if (isTerminal(item.status)) throw new Error('A closed item keeps its conditions');
        if (executions.some((e) => e.status === 'running')) throw new Error('Finish the active execution first');
        const condition = this.condition(item, input.condition);
        if (!unresolved(item).includes(condition)) throw new Error(`${condition.id} is already ${condition.state}`);
        this.moveCondition(item, condition, this.receiver(id, input.to), input.reason, input.by);
        item.reason = `Condition ${condition.id} transferred to ${input.to}: ${input.reason}`;
        this.save(item);
        return item;
      })
      .immediate();
  }
  absorb(id: string, input: { into: string; reason: string; by: string }): WorkItem {
    if (this.remote) {
      this.requireRemoteFeature('conditions');
      return this.remoteMutation('absorb', [id, input]);
    }
    return this.db
      .transaction(() => {
        required(input?.reason, 'reason');
        required(input.by, 'by');
        const { item, executions } = this.get(id);
        rejectMainline(item, 'absorb');
        if (isTerminal(item.status)) throw new Error(`${id} is already ${item.status}`);
        if (executions.some((e) => e.status === 'running')) throw new Error('Finish the active execution first');
        const receiver = this.receiver(id, input.into);
        for (const condition of unresolved(item)) this.moveCondition(item, condition, receiver, input.reason, input.by);
        item.status = 'absorbed';
        item.absorbedInto = receiver.id;
        delete item.pause;
        item.reason = `Absorbed into ${receiver.id}: ${input.reason}`;
        this.save(item);
        this.liftChildren(item);
        return item;
      })
      .immediate();
  }
  private receiver(from: string, id: string): WorkItem {
    required(id, 'target item');
    if (id === from) throw new Error('A condition stays with its item; name another item');
    const { item, executions } = this.get(id);
    if (item.kind === 'mainline') throw new Error(`${id} is a mainline; transfer to one of its items`);
    if (isTerminal(item.status)) throw new Error(`${id} is ${item.status}; transfer to an open item`);
    if (executions.some((e) => e.status === 'running')) throw new Error(`Finish the active execution of ${id} first`);
    return item;
  }
  private moveCondition(
    source: WorkItem,
    condition: AcceptanceCondition,
    receiver: WorkItem,
    reason: string,
    by: string,
  ): void {
    const [added] = conditionsFrom(
      [
        {
          text: condition.text,
          check: condition.check,
          notBefore: condition.notBefore,
          via: condition.via,
          label: condition.label,
        },
      ],
      receiver.acceptance,
      { keep: [condition] },
    );
    receiver.acceptance = [
      ...receiver.acceptance,
      { ...added, transferredFrom: { item: source.id, condition: condition.id } },
    ];
    receiver.reason = `Took over condition ${condition.id} of ${source.id}: ${reason}`;
    this.save(receiver);
    this.resolve(source, condition.id, {
      state: 'transferred',
      transferredTo: { item: receiver.id, condition: added.id, reason, by, at: now() },
    });
  }
  conditionMigration(decisions: MigrationDecisions = {}): {
    pending: number;
    migratedAt: string | null;
    before: Partial<Record<string, number>>;
    after: Partial<Record<ItemStatus, number>>;
    flags: LegacyFlag[];
  } {
    if (this.remote) {
      this.requireRemoteFeature('conditions');
      return this.remoteQuery('conditionMigration', [decisions]);
    }
    const rows = (this.db.prepare('SELECT payload FROM work_items ORDER BY rowid').all() as { payload: string }[]).map(
      (row) => JSON.parse(row.payload) as WorkItem,
    );
    const executions = this.executionsByItem();
    const before: Partial<Record<string, number>> = {};
    const after: Partial<Record<ItemStatus, number>> = {};
    const flags: LegacyFlag[] = [];
    let pending = 0;
    this.validDecisions(rows, decisions);
    for (const raw of rows) {
      before[raw.status] = (before[raw.status] ?? 0) + 1;
      let item = raw;
      if (isLegacyItem(raw)) {
        pending += 1;
        const converted = fromLegacy(raw, executions.get(raw.id) ?? [], decisions);
        item = converted.item;
        flags.push(...converted.flags);
      }
      after[item.status] = (after[item.status] ?? 0) + 1;
    }
    const recorded = this.db.prepare('SELECT value FROM work_metadata WHERE key=?').get(CONDITION_MODEL_KEY) as
      { value: string } | undefined;
    return {
      pending,
      migratedAt: recorded ? (JSON.parse(recorded.value) as { at: string }).at : null,
      before,
      after,
      flags,
    };
  }
  migrateConditions(input: { approvedBy: string; decisions?: MigrationDecisions }): ReturnType<
    WorkStore['conditionMigration']
  > & {
    backupPath: string | null;
  } {
    if (this.remote) {
      this.requireRemoteFeature('conditions');
      return this.remoteMutation('migrateConditions', [input]);
    }
    return this.db
      .transaction(() => {
        required(input?.approvedBy, 'approvedBy');
        const decisions = input.decisions ?? {};
        const plan = this.conditionMigration(decisions);
        if (!plan.pending) return { ...plan, backupPath: null };
        const backupPath = backupSnapshot(this.file, snapshotDatabase(this.db, true));
        const executions = this.executionsByItem();
        const at = now();
        for (const row of this.db.prepare('SELECT payload FROM work_items ORDER BY rowid').all() as {
          payload: string;
        }[]) {
          const raw = JSON.parse(row.payload) as WorkItem;
          if (!isLegacyItem(raw)) continue;
          const { item } = fromLegacy(raw, executions.get(raw.id) ?? [], decisions);
          this.appendHistory(item, { at, from: raw.status, to: item.status, reason: 'Condition model migration' });
          this.db.prepare('UPDATE work_items SET payload=? WHERE id=?').run(JSON.stringify(item), item.id);
        }
        this.db.prepare('INSERT OR REPLACE INTO work_metadata(key,value) VALUES (?,?)').run(
          CONDITION_MODEL_KEY,
          JSON.stringify({
            at,
            approvedBy: input.approvedBy,
            decisions,
            before: plan.before,
            after: plan.after,
            backupPath,
          }),
        );
        return { ...plan, migratedAt: at, backupPath };
      })
      .immediate();
  }
  private validDecisions(rows: WorkItem[], decisions: MigrationDecisions): void {
    if (!decisions || typeof decisions !== 'object') throw new Error('decisions must be an object');
    const executions = this.executionsByItem();
    const flags = rows.filter(isLegacyItem).flatMap((raw) => fromLegacy(raw, executions.get(raw.id) ?? []).flags);
    for (const entry of decisions.conditions ?? []) {
      if (!['met', 'production', 'user'].includes(entry?.as))
        throw new Error('A condition decision is met, production or user');
      if (!flags.some((f) => f.kind === 'pending-wording' && f.item === entry.item && f.condition === entry.condition))
        throw new Error(`${entry.item} ${entry.condition} is not on the checklist of pending wording`);
    }
    const ids = new Set(rows.map((row) => row.id));
    for (const entry of decisions.absorbed ?? []) {
      if (!flags.some((f) => f.kind === 'absorption-candidate' && f.item === entry?.item))
        throw new Error(`${entry?.item} is not an absorption candidate`);
      if (!ids.has(entry.into) || entry.into === entry.item)
        throw new Error(`${entry.item} cannot be absorbed into ${entry.into}`);
    }
  }
  private read(raw: WorkItem): WorkItem {
    return this.current(raw, this.executionsOf(raw.id));
  }
  private execution(id: string): WorkExecution {
    const row = this.db.prepare('SELECT payload FROM work_executions WHERE id=?').get(id) as
      { payload: string } | undefined;
    if (!row) throw new Error(`Unknown execution: ${id}`);
    return JSON.parse(row.payload) as WorkExecution;
  }
  correctExecution(
    executionId: string,
    input: { field: ExecutionCorrection['field']; value: string; reason: string; correctedBy: string },
  ): WorkExecution {
    if (this.remote) return this.remoteMutation('correctExecution', [executionId, input]);
    return this.db
      .transaction(() => {
        if (input.field !== 'agent' && input.field !== 'session')
          throw new Error('Only agent or session can be corrected');
        required(input.value, 'value');
        required(input.reason, 'reason');
        required(input.correctedBy, 'correctedBy');
        if (input.field === 'session' && !SESSION_ID_PATTERN.test(input.value))
          throw new Error(`Malformed session ID: ${input.value}`);
        const execution = this.execution(executionId);
        if (execution.status === 'running') throw new Error('Finish or recover the execution before correcting it');
        const current = identities(execution, input.field).at(-1)!;
        if (current === input.value) throw new Error(`${input.field} already reads ${input.value}`);
        const executions = this.get(execution.itemId).executions;
        const position = executions.findIndex((e) => e.id === execution.id);
        const pairedWith = executions.filter((e, index) =>
          execution.role === 'verification'
            ? e.role === 'implementation' && index < position
            : e.role === 'verification' && index > position,
        );
        const overlappedBefore = new Set(pairedWith.filter((e) => shareIdentity(e, execution)).map((e) => e.id));
        execution.corrections = [
          ...(execution.corrections ?? []),
          {
            field: input.field,
            from: current,
            to: input.value,
            reason: input.reason,
            correctedBy: input.correctedBy,
            at: now(),
          },
        ];
        if (pairedWith.some((e) => !overlappedBefore.has(e.id) && shareIdentity(e, execution)))
          throw new Error(
            `Correcting ${input.field} to ${input.value} would give implementation and verification of ${execution.itemId} the same identity`,
          );
        if (execution.archive.status === 'synced') execution.archive = { ...execution.archive, status: 'pending' };
        this.saveExecution(execution);
        return execution;
      })
      .immediate();
  }
  executions(filter: WorkExecutionFilter = {}): WorkExecution[] {
    if (this.remote) return this.remoteQuery('executions', [filter]);
    return (
      this.db
        .prepare(
          'SELECT payload FROM work_executions WHERE (@id IS NULL OR id=@id) AND (@itemId IS NULL OR item_id=@itemId) AND (@status IS NULL OR status=@status) ORDER BY rowid',
        )
        .all({ id: filter.id ?? null, itemId: filter.itemId ?? null, status: filter.status ?? null }) as {
        payload: string;
      }[]
    )
      .map((row) => JSON.parse(row.payload) as WorkExecution)
      .filter(
        (execution) =>
          (!filter.topic || execution.topic === filter.topic) && (!filter.role || execution.role === filter.role),
      );
  }
  historyCompaction(): HistoryCompaction {
    if (this.remote) {
      this.requireRemoteFeature('history-diff');
      return this.remoteQuery('historyCompaction', []);
    }
    return this.compactionPlan(false).summary;
  }
  compactHistory(input: { approvedBy: string }): HistoryCompaction & {
    backupPath: string | null;
    vacuum: string;
  } {
    if (this.remote) {
      this.requireRemoteFeature('history-diff');
      return this.remoteMutation('compactHistory', [input]);
    }
    const result = this.db
      .transaction(() => {
        required(input?.approvedBy, 'approvedBy');
        const preview = this.compactionPlan(false).summary;
        if (!preview.exact)
          throw new Error(
            `History of ${preview.mismatches.join(', ')} does not fold back exactly; nothing was written`,
          );
        if (!preview.rewritten && !preview.executions.matched) return { ...preview, backupPath: null };
        const backupPath = backupSnapshot(this.file, snapshotDatabase(this.db, true));
        const applied = this.compactionPlan(true).summary;
        this.db
          .prepare('INSERT OR REPLACE INTO work_metadata(key,value) VALUES (?,?)')
          .run(
            HISTORY_COMPACTION_KEY,
            JSON.stringify({ at: now(), approvedBy: input.approvedBy, backupPath, summary: applied }),
          );
        return { ...applied, backupPath };
      })
      .immediate();
    if (!result.backupPath) return { ...result, vacuum: 'not needed' };
    try {
      this.db.exec('VACUUM');
      return { ...result, vacuum: 'done' };
    } catch (error) {
      return { ...result, vacuum: `skipped: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  private compactionPlan(write: boolean): { summary: HistoryCompaction } {
    const summary: HistoryCompaction = {
      items: 0,
      rows: 0,
      rewritten: 0,
      bytesBefore: 0,
      bytesAfter: 0,
      exact: true,
      mismatches: [],
      executions: { withSnapshot: 0, matched: 0, unmatched: 0, bytesBefore: 0, bytesAfter: 0 },
    };
    const ids = this.db.prepare('SELECT DISTINCT item_id AS id FROM work_history ORDER BY item_id').all() as Array<{
      id: string;
    }>;
    const selectRows = this.db.prepare(
      'SELECT rowid AS rowid,payload FROM work_history WHERE item_id=? ORDER BY rowid',
    );
    const updateRow = this.db.prepare('UPDATE work_history SET payload=? WHERE rowid=?');
    const selectExecutions = this.db.prepare(
      "SELECT id,payload FROM work_executions WHERE item_id=? AND json_extract(payload,'$.itemSnapshot') IS NOT NULL ORDER BY rowid",
    );
    const updateExecution = this.db.prepare('UPDATE work_executions SET payload=? WHERE id=?');
    for (const { id } of ids) {
      const rows = selectRows.all(id) as Array<{ rowid: number; payload: string }>;
      const stored = rows.map((row) => JSON.parse(row.payload) as StoredHistoryRow);
      const original = materialize(stored);
      const expected = original.map((row) => JSON.stringify(row));
      let previous: WorkItem | null = null;
      const rebuilt = stored.map((row, index) => {
        const state = original[index].snapshot;
        if (!state) return row;
        const { at, from, to, reason } = row;
        const next = historyRow(previous, state, { at, from, to, reason });
        previous = state;
        return next;
      });
      summary.items += 1;
      summary.rows += rows.length;
      const exact = materialize(rebuilt).every((row, index) => JSON.stringify(row) === expected[index]);
      if (!exact) {
        summary.exact = false;
        if (summary.mismatches.length < 20) summary.mismatches.push(id);
        continue;
      }
      rows.forEach((row, index) => {
        const payload = isDiffRow(stored[index]) ? row.payload : JSON.stringify(rebuilt[index]);
        summary.bytesBefore += row.payload.length;
        summary.bytesAfter += payload.length;
        if (payload === row.payload) return;
        summary.rewritten += 1;
        if (write) updateRow.run(payload, row.rowid);
      });
      if (write) {
        const reread = materialize(
          (selectRows.all(id) as Array<{ payload: string }>).map((row) => JSON.parse(row.payload) as StoredHistoryRow),
        );
        if (reread.some((row, index) => JSON.stringify(row) !== expected[index]))
          throw new Error(`History of ${id} changed while compacting; nothing was written`);
      }
      for (const row of selectExecutions.all(id) as Array<{ id: string; payload: string }>) {
        const execution = JSON.parse(row.payload) as WorkExecution;
        const snapshot = execution.itemSnapshot!;
        summary.executions.withSnapshot += 1;
        summary.executions.bytesBefore += row.payload.length;
        const started = Date.parse(execution.startedAt);
        let seq = 0;
        let distance = Number.POSITIVE_INFINITY;
        const wanted = withoutStamp(snapshot);
        original.forEach((entry, index) => {
          if (!entry.snapshot || withoutStamp(entry.snapshot) !== wanted) return;
          const gap = Math.abs(Date.parse(entry.at) - started);
          if (gap < distance) [seq, distance] = [index + 1, gap];
        });
        if (!seq) {
          summary.executions.unmatched += 1;
          summary.executions.bytesAfter += row.payload.length;
          continue;
        }
        const { itemSnapshot: _snapshot, ...rest } = execution;
        const payload = JSON.stringify({
          ...rest,
          itemAt: { seq, verificationEpoch: snapshot.verificationEpoch ?? 0 },
        });
        summary.executions.matched += 1;
        summary.executions.bytesAfter += payload.length;
        if (write) updateExecution.run(payload, row.id);
      }
    }
    return { summary };
  }
  pendingReports(): PendingReport[] {
    if (this.remote) return this.remoteQuery('pendingReports', []);
    const items = new Map<string, WorkItem>();
    return (
      this.db
        .prepare(
          "SELECT payload FROM work_executions WHERE status!='running' AND json_extract(payload,'$.report') IS NOT NULL AND json_extract(payload,'$.archive.status')!='synced' ORDER BY rowid",
        )
        .all() as { payload: string }[]
    ).map((row) => {
      const execution = JSON.parse(row.payload) as WorkExecution;
      if (execution.itemSnapshot) return { execution, item: null };
      const atStart = this.itemAtStart(execution);
      if (atStart) return { execution, item: atStart };
      if (!items.has(execution.itemId)) {
        const item = this.db.prepare('SELECT payload FROM work_items WHERE id=?').get(execution.itemId) as
          { payload: string } | undefined;
        if (!item) throw new Error(`Unknown work item: ${execution.itemId}`);
        items.set(execution.itemId, this.read(JSON.parse(item.payload) as WorkItem));
      }
      return { execution, item: items.get(execution.itemId)! };
    });
  }
  markArchives(outcomes: ArchiveOutcome[]): void {
    if (this.remote) return this.remoteMutation('markArchives', [outcomes]);
    this.db
      .transaction(() => {
        for (const { id, reference, error, failure } of outcomes) {
          const parsed = failure === undefined ? undefined : parseProductFailure(failure);
          if (failure !== undefined && !parsed) throw new Error('Invalid archive ProductFailure');
          const e = this.execution(id);
          e.archive = {
            status: reference ? 'synced' : 'pending',
            reference,
            error,
            ...(!reference && parsed ? { failure: parsed } : {}),
          };
          this.saveExecution(e);
        }
      })
      .immediate();
  }
}
function userConfirmable(item: WorkItem): boolean {
  return item.status === 'awaiting-integration' || item.status === 'follow-up';
}
function unresolved(item: WorkItem): AcceptanceCondition[] {
  const pending = new Set(pendingCode(item));
  return item.acceptance.filter((condition) => condition.state === 'open' || pending.has(condition));
}
function designChanged(current: WorkItemDesign, next: WorkItemDesign): boolean {
  const shape = (design: WorkItemDesign) =>
    JSON.stringify([design.size, [...design.scope].sort(), design.plan, design.planContent ?? null]);
  return shape(current) !== shape(next);
}
function mergeConditions(next: AcceptanceCondition[], current: AcceptanceCondition[]): AcceptanceCondition[] {
  if (sameConditions(next, current)) return current;
  const key = ({ text, check, notBefore, via, label }: AcceptanceCondition) =>
    JSON.stringify([text, check, notBefore ?? null, via ?? null, label ?? null]);
  const unused = [...current];
  const taken = new Set(current.map((condition) => condition.id));
  let counter = 1;
  return next.map((condition) => {
    const index = unused.findIndex((candidate) => key(candidate) === key(condition));
    if (index >= 0) return unused.splice(index, 1)[0];
    while (taken.has(`c${counter}`)) counter += 1;
    const id = `c${counter}`;
    taken.add(id);
    return { ...condition, id };
  });
}
function sameConditions(next: AcceptanceCondition[], current: AcceptanceCondition[]): boolean {
  const shape = (list: AcceptanceCondition[]) =>
    JSON.stringify(
      list.map(({ text, check, notBefore, via, label }) => [
        text,
        check,
        notBefore ?? null,
        via ?? null,
        label ?? null,
      ]),
    );
  return shape(next) === shape(current);
}
function dependencySatisfied(items: Map<string, WorkItem>, id: string, seen = new Set<string>()): boolean {
  const item = items.get(id);
  if (!item || seen.has(id)) return false;
  if (item.status === 'done') return true;
  seen.add(id);
  return item.status === 'absorbed' && !!item.absorbedInto && dependencySatisfied(items, item.absorbedInto, seen);
}
export const BRIEF_REQUIRED =
  'Design needs a brief: a few lines on what changes, why, the risks and what the user must decide; the approval card shows it first';
const BRIEF_MAX = 1200;
function validBrief(brief: unknown): void {
  if (typeof brief !== 'string' || !brief.trim()) throw new Error(BRIEF_REQUIRED);
  if (Array.from(brief).length > BRIEF_MAX)
    throw new Error(`brief must be at most ${BRIEF_MAX} characters; put the detail in the plan`);
}
function validRank(rank: unknown): asserts rank is number {
  if (!Number.isInteger(rank) || (rank as number) < 1 || (rank as number) > 1000)
    throw new Error('rank must be an integer from 1 to 1000');
}
function treeShape(raw: WorkItem): WorkItem {
  const { revertedMainline, ...record } = raw as WorkItem & { revertedMainline?: string };
  const parent =
    revertedMainline !== undefined && record.mainline !== revertedMainline ? record.mainline : storedParent(record);
  const { mainline: _old, parent: _parent, ...rest } = record;
  return parent === undefined ? rest : { ...rest, parent };
}
function withMainline(item: WorkItem, lookup: (id: string) => TreeNode | undefined): WorkItem {
  const root = rootMainline<TreeNode>(item, lookup);
  return root ? { ...item, mainline: root } : item;
}
function carriesMainlineFields(input: NewWorkItem): boolean {
  return input.kind === 'mainline' || input.mainline !== undefined || input.rank !== undefined;
}
function rethrowQueryFailure(error: unknown): never {
  if ((error instanceof AuthorityTransportError || error instanceof WorkStoreRpcError) && error.outcome === 'rejected')
    throw new Error(authorityHint(error.message), { cause: error });
  throw error;
}
function queryResult<T>(response: WorkStoreRpcResponse): T {
  if (response.operation !== 'query') throw new Error('Authority returned the wrong query response');
  return response.result as T;
}
function authorityHint(message: string): string {
  return message.includes('Unsupported work store RPC')
    ? `${message}; the authority runs older code, deploy the new commit there first`
    : message;
}
function rejectMainline(item: WorkItem, action: string): void {
  if (item.kind === 'mainline')
    throw new Error(`${item.id} is a mainline; ${action} applies only to the items that belong to it`);
}
function definedArgs(args: unknown[]): unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end -= 1;
  return args.slice(0, end);
}
export function identities(
  execution: Pick<WorkExecution, 'agent' | 'session' | 'corrections'>,
  field: ExecutionCorrection['field'],
): string[] {
  return [execution[field], ...(execution.corrections ?? []).filter((c) => c.field === field).map((c) => c.to)];
}
function shareIdentity(a: Pick<WorkExecution, 'agent' | 'session' | 'corrections'>, b: typeof a): boolean {
  return (['agent', 'session'] as const).some((field) =>
    identities(a, field).some((value) => identities(b, field).includes(value)),
  );
}
