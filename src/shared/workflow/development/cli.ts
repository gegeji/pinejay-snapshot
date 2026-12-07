import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  accessTokenFile,
  issueAccessToken,
  listAccessTokens,
  revokeAccessToken,
} from '../../../extensions/development/access-tokens.js';
import {
  bindWorkStoreAuthority,
  developmentRoot,
  handleWorkStoreRpc,
  openWorkStore,
  readWorkAuthorityConfig,
  workStorePath,
  WorkStoreRpcError,
  BRIEF_REQUIRED,
  type WorkAuthorityConfig,
  type WorkStoreRpcRequest,
} from '../../../extensions/development/store.js';
import { cliAccessToken, cliMachineClient } from '../work-authority-token.js';
import { migrateLegacy } from '../../../extensions/development/migration.js';
import { openConditions } from '../../../extensions/development/conditions.js';
import { remapRevisions } from '../../../extensions/development/revision-remap.js';
import { applyMainlinePlan, formatMainlineView } from '../../../extensions/development/mainlines.js';
import { requireDesignModule } from '../../../extensions/development/modules.js';
import {
  executionDigest,
  itemDigest,
  ITEM_PARTS,
  type FindFilter,
  type ItemPart,
} from '../../../extensions/development/agent-views.js';
import { syncReports } from '../../../extensions/development/reports.js';
import { localMachineName } from '../../../extensions/development/desks.js';
import { plannedStage, stageMatrix, type TriageDecision } from '../../../extensions/development/stages.js';
import { MainIndex } from './main-index.js';
import { loadTopicsState } from '../state.js';
import { newId } from '../../contracts/shared/ids.js';
import os from 'node:os';
import type {
  ExecutionReport,
  PauseKind,
  WithdrawalKind,
  ItemKind,
  ItemStatus,
  NewWorkItem,
  WorkExecution,
  WorkItem,
  WorkItemClassification,
  WorkItemDesign,
  WorkItemDetail,
} from '../../../extensions/development/types.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

const WORK_ITEMS_HELP = {
  usage: 'pnpm workflow work-items <action> [--id ITEM] [--input JSON_FILE] --json',
  reading:
    'Reads are bounded and name the command that reads further: find returns a few candidates, show what to do on one item, history and execution trace how it got there. Writes echo a digest. --full prints the complete stored objects for scripts and manual inspection.',
  actions: {
    find: 'Search items: --query "terms" (every term must match id, title, purpose, description, module, moduleKey, deduplicationKey or condition text) with optional --status a,b, --kind, --mainline, --module, --closed (include done, withdrawn, absorbed), --limit (default 10, at most 50) and --cursor from the previous page.',
    show: 'What to do on --id: purpose, impact, description (cut at 1500 chars), open conditions, design brief and plan path, authorization, pause and the latest execution summary. --part description|conditions|design reads that part in full; --full prints the stored item with all executions and history.',
    history:
      'Trace --id newest first: each entry with its seq, time, stage change, reason and changed fields (--limit, --cursor). --seq N shows the before and after values of that entry, --field F one value in full, --item the whole item as it was then.',
    executions:
      'Executions of --id newest first with role, status, agent, verdict and report summary (--limit, --cursor).',
    execution:
      'One execution --id EXECUTION with its full report; --item adds the item as it was when the execution started.',
    stages:
      'Read-only preview of the planned one-line stages for every open item: the stage, flags (running, paused, sent-back, expired, awaiting-approval, proposal-open), how the reviewed commit was found in origin/main (ancestor, same tree or same patch id) and the rule that applied, plus counts per stage and a stored-status by stage matrix. Optional --input {triage:{ITEM:todo|defer|withdraw}} applies triage results not yet in the store. Writes nothing.',
    stats:
      'Verification rounds across the whole store in one call: rounds per item, items with three or more, first-round pass rate, verifications after a pass (and how many had no implementation in between), outcomes, and the same by month of first verification and by item kind.',
    create:
      'Report an item: title, kind, module, purpose, impact, description, acceptance; optional deduplicationKey and parent (the item ID to hang under: a mainline, or an item under one; the tree holds at most three levels, mainline, item, child item). acceptance entries are strings (code conditions) or {text,check:code|production|user,notBefore?,via?,label?}; a production condition names in via the read-only interface that proves it, a user condition needs label (a short plain title, at most 30 characters) and plain text without item or condition IDs, paths or interface names because the user reads both on Telegram, and at least one condition is code. kind mainline also needs authorizedBy (the user instruction) and may take rank. Write for the owner, who has not read the code: title is one sentence on what goes wrong in which situation as a user would notice it, without paths, function names or item IDs; module is the everyday name of the feature area; purpose is the effect once fixed; impact says who meets it, how often, how bad, and whether they can notice or work around it (say so when unsure); description opens with one or two plain paragraphs on the background, what is wrong now and what it should be, and ends with a separate paragraph starting "技术线索：" that holds code locations, commits and sources. Name another item by what it is, with its ID in brackets. The development workflow design has the full rules and an example.',
    amend:
      'Replace the descriptive fields with {item,reason,invalidateVerification?}; item.parent sets (ID) or clears (null) the item it hangs under and never invalidates verification; omitted keeps it.',
    design:
      'Record a design with {design:{size:small|large,brief,scope:[paths],plan:text-or-doc-path,topic:slug},reason,authorizedBy?}. authorizedBy quotes the owner instruction that assigned this work and authorizes it at once; without it the design requests website approval. brief is required: a few lines on what changes, why, the risks and what the user must decide; the approval card opens with it. A file-backed plan is captured for review.',
    approvals: 'List requests pending website approval; --processed lists recorded decisions.',
    start:
      'Start implementation with {agent,tool?,minutes?}; session and execution are issued automatically. Implementation runs 120 minutes and verification 60 unless minutes says otherwise (at most 240).',
    extend:
      'Extend the running execution --id EXECUTION by {minutes,reason,session}; only its own session can, up to 24 hours from the start.',
    retract:
      'Withdraw the report of the finished execution --id EXECUTION with {reason,by}. The report stays readable but decides nothing; if the item rests on it, the item returns to the step before.',
    submit:
      'Submit the running implementation by item ID with {report:{summary,changes,evidence,remaining,revision,usage,partial?}}. partial:true records finished parts with remaining listing the rest; the item stays in implementation.',
    verify:
      'Start an independent verifier with {agent,tool?,revision?,reason?}; returns a clean checkout. A failed review can retry the same revision with reason, without resubmission.',
    report:
      'Submit an execution report by execution ID with {report}. Verification records conditions:[{id,met,evidence}] for every open code condition (the verdict follows), or the older verdict with one acceptanceEvidence entry per open code condition. Once every code condition passes the item is recorded as integrated if the verified commit is in main; a second failed review under one design pauses the item for the user. Without --id, registers an item.',
    record:
      'Record an open production condition of --id with {condition,evidence,by,via?} in follow-up, once the verified commit is integrated, and after its notBefore; via is the read-only interface the check used. User conditions are confirmed on the website, in Telegram admin, or with confirm when the user says so, once the code conditions pass.',
    confirm:
      "Record the user's confirmation of a user condition of --id with {condition,authorizedBy,by}; authorizedBy is the user's own words saying so, and the record shows it was made by an agent for the user. Do this only when the user has said it; without their words it is refused.",
    waive:
      "Record the user's waiver of an open condition of --id with {condition,authorizedBy,by,reason}; authorizedBy is the user's own words, reason says why it no longer applies. Only when the user has said it.",
    relabel:
      'Reword an open user condition of --id with {condition,label,text,reason,by} so the user can read it. Stage, authorization, results and revisions stay as they are and the earlier wording stays in the history; amend would void them. Messages already sent are not changed.',
    unrecord:
      'Undo a confirmation or waiver that an agent recorded for the user, on --id with {condition,by,reason}; the condition becomes open again and the earlier record stays in the history. Records made on the website or in Telegram cannot be undone.',
    transfer: 'Hand open condition {condition,to,reason,by} of --id to another open item, which adds it.',
    absorb: 'Merge --id into {into,reason,by}; its open conditions move to that item and --id ends absorbed.',
    close:
      'Check that the verified commit is in origin/main (fetched first) or main and record it as integrated: {integratedRevision,proposalHandoff?:ITEM}. Runs once the code conditions pass; the item moves to follow-up while production or user conditions remain, otherwise done. The Host sweep does the same once the running build holds the verified commit; run it by hand after merging and before deploying, or when main holds the work under another commit with the reviewed Git tree. A large plan still in docs/proposals does not block closing: the item records it as retained (proposalRetained), with the open items that still use it or the item proposalHandoff names.',
    pause:
      'Pause --id in its stage with {kind:waiting-user|waiting-external|waiting-item,reason,by,item?,expectedBy?}; a running execution ends with the reason. Nothing starts on a paused item.',
    unpause: 'Lift the pause of --id with {reason}; the item continues in its derived stage.',
    'migrate-conditions':
      'Without --apply, show what the condition-model migration changes: stage counts before and after and the records a person must classify. An optional --input {decisions:{conditions:[{item,condition,as:met|production|user}],absorbed:[{item,into}]}} previews the approved checklist; --apply with {approvedBy,decisions?} persists it after a backup.',
    'compact-history':
      'Without --apply, count what storing history as diffs changes: rows, bytes before and after, whether every row folds back exactly, and executions whose item snapshot matches a history row. --apply with {approvedBy} (the user approval) backs up, rewrites in one transaction, checks again and runs VACUUM; nothing is written unless every row folds back exactly.',
    checkin:
      'Report this machine to the desk list, as the Host does every five minutes; the first report from a machine adds its desk on the development page. Machines without a Host or checkout can post the same checkIn mutation to the HTTPS gateway from a five-minute timer.',
    recover:
      'Mark running executions past their deadline as expired (the Host sweep does this too). The item waits for a claim again; the owner may still submit late until someone claims.',
    'remap-revisions':
      'After a Git history rewrite: without --input, count open items whose revisions are not commits here. {source:{autoPair:{output,oldRepository?}}} writes a reviewable map outside the checkout; {source:{mappingFile},apply?,approvedBy?,reason?} previews it, and with apply:true plus the user approval re-points the items, keeping reports, observation and verification.',
    list: 'find without a query: open items in the order next would take them, 10 per page. --full keeps the unbounded output (--open, --status, --kind; --compact for identities only) for scripts.',
    next: 'What to do on the first item an agent may start (--role implementation|verification), as show returns it; ranked mainlines go first. A review verdict is shown as reference and never skips an item.',
    mainline:
      'Mainlines in rank order with their items, progress and next startable item; text by default, --json for data, --all includes closed mainlines.',
    'mainline-rank': 'Set a mainline rank with {id,rank,authorizedBy,reason}; only the user ranks mainlines.',
    'mainline-declare':
      'Turn an existing item into a mainline with {authorizedBy,reason}; only the user adds mainlines.',
    'mainline-assign':
      'Hang --id directly under a mainline with {mainline:ID|null,reason}; parent-set names any parent.',
    'parent-set':
      'Hang --id under another item with {parent:ID|null,reason}, in any status; the item moves with its children and the history records the move. Triage uses it to group related items under one parent: a mainline is the root, and the tree holds at most three levels (mainline, item, child item); an item that would go deeper must be registered on its own. A true duplicate is withdrawn instead, with withdrawal duplicate and the repeated item ID in reason.',
    'migrate-parents':
      'Without --apply, count the records that still name a mainline instead of a parent. --apply with {approvedBy} stores each mainline as the parent after a backup; --revert with {approvedBy} writes the root mainline back into the old field so older code reads the same grouping, keeping the parent.',
    classify:
      'Record where --id belongs and whether it still holds with {moduleKey?,scope?,review?,reason}; null clears a field. moduleKey is a docs/design module slug, scope is system|module, review is {verdict:current|duplicate-candidate|stale|needs-repro,summary,evidence:[...],duplicateOf?,basis?:{symptom,origin,fix} (stale only),revision?} and needs agent (plus tool or an issued session). Never changes status, authorization or verification.',
    'mainline-apply':
      'Bring mainlines to a plan {mainlines:[{id,rank,authorizedBy,reason,members:[IDs],create?:{title,module,purpose,impact,description,acceptance}}]}; idempotent, --dry-run lists the steps only.',
    transition:
      'Move an item with {status,reason,authorizedBy?,withdrawal?,revisitAt?}: withdrawn needs withdrawal obsolete|mistaken|abandoned|duplicate (duplicate names the repeated item ID in reason; merged items use absorb), and its open child items move up one level; deferred moves a triaged proposed item aside with reason (why it waits) and an optional revisitAt ISO date, and goes back to proposed, to withdrawn, or straight to design; ready sends submitted work back when the problem reappears. A mainline moves between ready, done and withdrawn and always needs authorizedBy; it closes (done) only when nothing below it is open.',
    'bind-authority':
      'Bind this installation to one authority with {version:1,sshTarget,codeRoot,sudoUser?,node,https?:{url}}; backs up and merges both stores before freezing local writes. On a bound store, a config that differs only in https updates the transport.',
    'access-token':
      'On the authority host: issue --label TEXT prints a new HTTPS gateway token once; list shows tokens without secrets; revoke --id TOKEN_ID.',
  },
};

const READ_VIEWS = new Set(['list', 'find', 'show', 'history', 'executions', 'execution', 'next', 'packet']);
const WRITES = new Set([
  'create',
  'report',
  'submit',
  'amend',
  'design',
  'start',
  'verify',
  'claim',
  'extend',
  'retract',
  'correct',
  'pause',
  'unpause',
  'record',
  'confirm',
  'waive',
  'relabel',
  'unrecord',
  'transfer',
  'absorb',
  'transition',
  'close',
  'complete',
  'classify',
  'mainline-rank',
  'mainline-declare',
  'mainline-assign',
  'parent-set',
  'checkin',
]);

type DigestStore = Pick<ReturnType<typeof openWorkStore>, 'historyEntries'>;

function writeDigest(result: unknown, store: DigestStore): unknown {
  if (!result || typeof result !== 'object') return result;
  const record = result as Record<string, unknown>;
  const show = (itemId: string) => `pnpm workflow work-items show --id ${itemId}`;
  if ('item' in record && Array.isArray(record.executions)) {
    const detail = result as WorkItemDetail & Record<string, unknown>;
    const { item, executions, history: _history, ...rest } = detail;
    const latest = executions.at(-1);
    const [change] = store.historyEntries(item.id, { limit: 1 }).items;
    return {
      item: itemDigest(item),
      changed: change?.changed ?? null,
      ...rest,
      ...(latest ? { execution: executionDigest(latest) } : {}),
      show: show(item.id),
    };
  }
  if ('itemId' in record && 'role' in record) return executionDigest(result as WorkExecution);
  if ('acceptance' in record && typeof record.id === 'string') {
    const item = result as WorkItem;
    const [latest] = store.historyEntries(item.id, { limit: 1 }).items;
    return { ...itemDigest(item), changed: latest?.changed ?? null, show: show(item.id) };
  }
  return result;
}

export async function workItemsCommand(argv: string[], root: string): Promise<number> {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i < 0 ? undefined : argv[i + 1];
  };
  const action = argv[1] ?? 'list';
  const full = argv.includes('--full');
  const numeric = (flag: string) => {
    const raw = value(flag);
    if (raw === undefined) return undefined;
    if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be a positive integer`);
    return Number(raw);
  };
  const nextPage = (page: { nextCursor?: string }) => {
    if (!page.nextCursor) return page;
    const rest: string[] = [action];
    for (let i = 2; i < argv.length; i += 1) {
      if (argv[i] === '--cursor') i += 1;
      else rest.push(argv[i]);
    }
    const quoted = [...rest, '--cursor', page.nextCursor].map((arg) =>
      /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`,
    );
    return { ...page, more: `pnpm workflow work-items ${quoted.join(' ')}` };
  };
  const readInput = (): Record<string, unknown> => {
    const file = value('--input');
    if (!file) throw new Error('--input <json-file> is required');
    const parsed: unknown = JSON.parse(fs.readFileSync(path.resolve(root, file), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Input must be a JSON object');
    return parsed as Record<string, unknown>;
  };
  if (action === 'rpc' || action === 'bind-authority') {
    try {
      const result =
        action === 'rpc'
          ? handleWorkStoreRpc(workStorePath(root), JSON.parse(await readStdin()) as WorkStoreRpcRequest)
          : bindWorkStoreAuthority(workStorePath(root), readInput() as unknown as WorkAuthorityConfig);
      console.log(JSON.stringify({ ok: true, result }));
      return 0;
    } catch (error) {
      console.log(
        JSON.stringify({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          outcome: error instanceof WorkStoreRpcError ? error.outcome : 'unknown',
        }),
      );
      return 2;
    }
  }
  if (action === 'access-token') {
    try {
      const file = workStorePath(root);
      if (readWorkAuthorityConfig(file))
        throw new Error('This work store is bound to a remote authority; manage access tokens on the authority host');
      const tokens = accessTokenFile(file);
      const sub = argv[2];
      let result: unknown;
      if (sub === 'issue') result = issueAccessToken(tokens, value('--label') ?? '');
      else if (sub === 'list') result = listAccessTokens(tokens);
      else if (sub === 'revoke') {
        const tokenId = value('--id');
        if (!tokenId) throw new Error('--id is required');
        result = revokeAccessToken(tokens, tokenId);
      } else throw new Error('access-token needs issue, list or revoke');
      console.log(JSON.stringify({ ok: true, result }, null, 2));
      return 0;
    } catch (error) {
      console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      return 2;
    }
  }
  if (action === 'help' || argv.includes('--help')) {
    console.log(JSON.stringify({ ok: true, result: WORK_ITEMS_HELP }, null, 2));
    return 0;
  }
  let openedStore: ReturnType<typeof openWorkStore> | undefined;
  try {
    const store = openWorkStore(root, { accessToken: cliAccessToken(), machineClient: cliMachineClient() });
    openedStore = store;
    const input = readInput;
    const id = () => {
      const id = value('--id');
      if (!id) throw new Error('--id is required');
      return id;
    };
    let result: unknown;
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const issueSession = (data: Record<string, unknown>, cwd: string) => {
      const tool = data.tool ?? 'codex';
      if (!['claude', 'codex', 'other'].includes(String(tool))) throw new Error('tool must be claude, codex or other');
      if (typeof data.agent !== 'string' || !data.agent.trim()) throw new Error('agent is required');
      const session = newId(String(tool));
      store.recordSession({ id: session, tool: String(tool), cwd, branch: git('branch', '--show-current') });
      return { agent: data.agent, session };
    };
    const gitFailure = (error: unknown) => {
      const message = error instanceof Error ? error.message.split('\n', 1)[0] : String(error);
      const stderr = (error as { stderr?: Buffer | string }).stderr?.toString().trim();
      return stderr ? `${message}\n${stderr}` : message;
    };
    const installCheckoutDependencies = (checkout: string) => {
      const installs = [
        {
          directory: '.',
          lockfile: 'pnpm-lock.yaml',
          command: 'pnpm',
          args: ['install', '--frozen-lockfile', '--prefer-offline'],
        },
        {
          directory: 'container/agent-runner',
          lockfile: 'bun.lock',
          command: 'bun',
          args: ['install', '--frozen-lockfile'],
        },
      ];
      for (const install of installs) {
        const directory = path.join(checkout, install.directory);
        if (!fs.existsSync(path.join(directory, install.lockfile))) continue;
        try {
          execFileSync(install.command, install.args, {
            cwd: directory,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, CI: 'true' },
          });
        } catch (error) {
          const output = [(error as { stdout?: string }).stdout, (error as { stderr?: string }).stderr]
            .map((text) => text?.trim())
            .filter(Boolean)
            .join('\n')
            .split('\n')
            .slice(-20)
            .join('\n');
          const message = error instanceof Error ? error.message.split('\n', 1)[0] : String(error);
          throw Object.assign(
            new Error(`${install.command} ${install.args.join(' ')} failed in ${install.directory}: ${message}`, {
              cause: error,
            }),
            { stderr: output },
          );
        }
      }
    };
    const discardCheckout = (checkout: string, realPath: string): string[] => {
      const problems: string[] = [];
      try {
        git('worktree', 'remove', '--force', '--force', checkout);
      } catch {
        try {
          fs.rmSync(checkout, { recursive: true, force: true });
        } catch (error) {
          problems.push(`removing ${checkout}: ${gitFailure(error)}`);
        }
      }
      try {
        const listed = git('worktree', 'list', '--porcelain')
          .split('\n')
          .some((line) => line === `worktree ${checkout}` || line === `worktree ${realPath}`);
        if (listed) git('worktree', 'prune');
      } catch (error) {
        problems.push(`pruning worktree records: ${gitFailure(error)}`);
      }
      return problems;
    };
    const activeExecution = (itemId: string, role: WorkExecution['role']) => {
      const executions = store.get(itemId).executions;
      const execution =
        executions.find((e) => e.role === role && e.status === 'running') ??
        [executions.at(-1)].find((e) => e?.role === role && e.status === 'expired');
      if (!execution) throw new Error(`No running ${role} execution for ${itemId}`);
      return execution;
    };
    const closeItem = (itemId: string, sha: string, handoffTo: string | undefined, explicit = false) => {
      const primary = developmentRoot(root);
      const succeeds = (...args: string[]) => {
        try {
          execFileSync('git', args, { cwd: primary, stdio: 'pipe' });
          return true;
        } catch {
          return false;
        }
      };
      let fetchError: string | undefined;
      try {
        execFileSync('git', ['fetch', '--quiet', 'origin', 'main'], { cwd: primary, stdio: 'pipe' });
      } catch (error) {
        const stderr = (error as { stderr?: Buffer | string }).stderr?.toString().trim();
        fetchError = stderr || (error instanceof Error ? error.message : String(error));
      }
      if (
        !succeeds('merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main') &&
        !succeeds('merge-base', '--is-ancestor', sha, 'refs/heads/main')
      )
        throw new Error(
          `${sha} is not in origin/main or main${fetchError ? `; fetching origin main failed: ${fetchError}` : ''}`,
        );
      const item = store.get(itemId).item;
      const design = item.design;
      const proposalPath = design?.size === 'large' ? design.plan.split('#')[0] : undefined;
      const proposalStillExists =
        !!proposalPath &&
        proposalPath.startsWith('docs/proposals/') &&
        succeeds('cat-file', '-e', `${sha}:${proposalPath}`);
      if (handoffTo !== undefined) {
        if (!proposalStillExists)
          throw new Error('proposalHandoff only applies while the proposal still exists at the integrated revision');
        const target = store.get(handoffTo).item;
        if (target.id === itemId || ['done', 'withdrawn', 'absorbed'].includes(target.status))
          throw new Error('Proposal handoff needs another open item');
      }
      const reviewedRevision = item.verificationRevision ?? item.revision;
      let integration;
      if (reviewedRevision && reviewedRevision !== sha) {
        const reviewedTree = git('rev-parse', `${reviewedRevision}^{tree}`);
        const integratedTree = git('rev-parse', `${sha}^{tree}`);
        if (reviewedTree !== integratedTree)
          throw new Error('Integrated content changed; verify the affected changes before closing');
        integration = { reviewedRevision, reviewedTree, integratedTree };
      }
      const closed = store.complete(
        itemId,
        sha,
        undefined,
        integration ?? null,
        proposalStillExists ? { path: proposalPath, ...(handoffTo ? { handoffTo } : {}) } : null,
      );
      return explicit &&
        closed.status === 'follow-up' &&
        !openConditions(closed, 'production').length &&
        !openConditions(closed, 'user').length
        ? store.complete(itemId, sha, undefined, integration ?? null, null)
        : closed;
    };
    const withClosure = (itemId: string) => {
      const detail = store.get(itemId);
      if (detail.item.status !== 'awaiting-integration') return detail;
      const target = detail.item.verificationRevision ?? detail.item.revision;
      try {
        return { ...store.get(closeItem(itemId, target!, undefined).id), closure: { closed: true } };
      } catch (error) {
        return {
          ...detail,
          closure: { closed: false, reason: error instanceof Error ? error.message : String(error) },
        };
      }
    };
    if (action === 'list' && full) {
      const filter = {
        open: argv.includes('--open'),
        status: value('--status') as ItemStatus | undefined,
        kind: value('--kind') as ItemKind | undefined,
      };
      result = argv.includes('--compact') ? store.summaries(filter) : store.list(filter);
    } else if (action === 'list' || action === 'find') {
      if (action === 'list' && value('--query') !== undefined) throw new Error('Use find to search with --query');
      const filter: FindFilter = {
        ...(value('--query') !== undefined ? { query: value('--query') } : {}),
        ...(value('--status') ? { status: value('--status')!.split(',') as ItemStatus[] } : {}),
        ...(value('--kind') ? { kind: value('--kind') as ItemKind } : {}),
        ...(value('--mainline') ? { mainline: value('--mainline') } : {}),
        ...(value('--module') ? { module: value('--module') } : {}),
        ...(argv.includes('--closed') ? { closed: true } : {}),
        ...(numeric('--limit') !== undefined ? { limit: numeric('--limit') } : {}),
        ...(value('--cursor') !== undefined ? { cursor: value('--cursor') } : {}),
      };
      result = nextPage(store.find(filter));
    } else if (action === 'approvals') result = store.approvals(argv.includes('--processed'));
    else if (action === 'show') {
      const part = value('--part');
      if (part !== undefined && !ITEM_PARTS.includes(part as ItemPart))
        throw new Error(`--part must be one of ${ITEM_PARTS.join(', ')}`);
      result = full ? store.get(id()) : store.view(id(), part as ItemPart | undefined);
    } else if (action === 'history') {
      const seq = numeric('--seq');
      result =
        seq === undefined
          ? nextPage(store.historyEntries(id(), { limit: numeric('--limit'), cursor: value('--cursor') }))
          : store.historyEntry(id(), seq, {
              ...(value('--field') !== undefined ? { field: value('--field') } : {}),
              ...(argv.includes('--item') ? { item: true } : {}),
            });
    } else if (action === 'executions')
      result = nextPage(store.executionPage(id(), { limit: numeric('--limit'), cursor: value('--cursor') }));
    else if (action === 'execution') result = store.executionView(id(), { item: argv.includes('--item') });
    else if (action === 'stats') result = store.stats();
    else if (action === 'stages') {
      const triage = (value('--input') ? (input().triage ?? {}) : {}) as Record<string, TriageDecision>;
      try {
        execFileSync('git', ['fetch', '--quiet', 'origin', 'main'], { cwd: root, stdio: 'ignore' });
      } catch {}
      const items = store.list();
      const byItem = new Map<string, WorkExecution[]>();
      for (const execution of store.executions())
        byItem.set(execution.itemId, [...(byItem.get(execution.itemId) ?? []), execution]);
      const open = items.filter((item) => !['done', 'withdrawn', 'absorbed'].includes(item.status));
      const since = open.map((item) => item.createdAt).sort()[0] ?? new Date().toISOString();
      const main = new MainIndex(root, 'origin/main', since);
      const rows = open.map((item) => {
        const planned = plannedStage({
          item,
          executions: byItem.get(item.id) ?? [],
          inMain: (revision) => main.match(revision),
          ...(triage[item.id] ? { triage: triage[item.id] } : {}),
        });
        return { id: item.id, title: item.title, kind: item.kind, status: item.status, ...planned };
      });
      const counts: Record<string, number> = {};
      for (const row of rows) counts[row.stage] = (counts[row.stage] ?? 0) + 1;
      result = {
        main: execFileSync('git', ['rev-parse', 'origin/main'], { cwd: root }).toString().trim(),
        open: rows.length,
        counts,
        matrix: stageMatrix(rows),
        items: rows,
      };
    } else if (action === 'create' || (action === 'report' && !value('--id')))
      result = store.create(input() as unknown as NewWorkItem);
    else if (action === 'design') {
      const data = input();
      const design = data.design as WorkItemDesign;
      if (typeof design?.brief !== 'string' || !design.brief.trim()) throw new Error(BRIEF_REQUIRED);
      const namedPlan = design?.plan?.trim().split('#', 1)[0];
      if (
        design?.size !== 'large' &&
        /^(docs|coordination)\/\S+\.md$/.test(namedPlan ?? '') &&
        !fs.existsSync(path.join(root, namedPlan!))
      )
        throw new Error(
          `Plan ${namedPlan} does not exist in this checkout; write the plan inline or commit the document first`,
        );
      if (design?.size === 'large') {
        const planPath = design.plan?.split('#', 1)[0];
        if (!/^docs\/proposals\/[^/]+\.md$/.test(planPath ?? '') || planPath.split('/').includes('..'))
          throw new Error('Large changes require a docs/proposals Markdown plan');
        const checkout = fs.realpathSync(root);
        const resolved = fs.realpathSync(path.join(checkout, planPath));
        if (!resolved.startsWith(`${checkout}${path.sep}`)) throw new Error('Plan resolves outside the checkout');
        design.planContent = fs.readFileSync(resolved, 'utf8');
      }
      result = store.design(id(), design, data.reason as string, data.authorizedBy as string | undefined);
    } else if (action === 'start' || action === 'verify') {
      const data = input();
      const itemId = id();
      const detail = store.get(itemId);
      let item = detail.item;
      const role = action === 'start' ? 'implementation' : 'verification';
      if (role === 'implementation' && !item.design) throw new Error('Record the topic design before starting');
      const topic = item.design?.topic ?? detail.executions.filter((e) => e.role === 'implementation').at(-1)?.topic;
      if (!topic) throw new Error('No topic design or legacy implementation topic found');
      let worktree = root;
      let createdWorktree: { path: string; realPath: string } | undefined;
      if (role === 'verification') {
        const target = (data.revision ?? item.verificationRevision ?? item.revision) as string;
        if (!target || !/^[a-f0-9]{40}$/.test(target)) throw new Error('Verification requires a full target revision');
        git('cat-file', '-e', `${target}^{commit}`);
        if (item.status === 'ready' || (data.revision && target !== (item.verificationRevision ?? item.revision))) {
          item = store.setVerificationTarget(itemId, target, data.reason as string);
        }
        worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-verification-'));
        createdWorktree = { path: worktree, realPath: fs.realpathSync(worktree) };
        try {
          git('worktree', 'add', '--detach', worktree, target);
          installCheckoutDependencies(worktree);
        } catch (error) {
          const problems = discardCheckout(createdWorktree.path, createdWorktree.realPath);
          throw new Error(
            [
              `Could not prepare the verification checkout: ${gitFailure(error)}`,
              ...problems.map((problem) => `Cleanup also failed: ${problem}`),
            ].join('\n'),
            { cause: error },
          );
        }
      }
      try {
        const identity = issueSession(data, worktree);
        result = store.claim({
          itemId,
          role,
          ...identity,
          topic,
          worktree,
          minutes: data.minutes as number | undefined,
          machine: localMachineName(),
        });
      } catch (error) {
        const problems = createdWorktree ? discardCheckout(createdWorktree.path, createdWorktree.realPath) : [];
        if (!problems.length) throw error;
        throw new Error(
          [
            error instanceof Error ? error.message : String(error),
            ...problems.map((p) => `Cleanup also failed: ${p}`),
          ].join('\n'),
          { cause: error },
        );
      }
    } else if (action === 'pause') {
      const data = input();
      result = store.pause(id(), {
        kind: data.kind as PauseKind,
        reason: data.reason as string,
        by: data.by as string,
        ...(data.item !== undefined ? { item: data.item as string } : {}),
        ...(data.expectedBy !== undefined ? { expectedBy: data.expectedBy as string } : {}),
      });
    } else if (action === 'unpause') result = store.unpause(id(), input().reason as string);
    else if (action === 'block' || action === 'resume' || action === 'observe')
      throw new Error(
        action === 'observe'
          ? 'Observation became production conditions: add {text,check:"production",notBefore,via} to acceptance, then record them with record'
          : `${action} is replaced by pause and unpause, which keep the stage`,
      );
    else if (action === 'record') {
      const data = input();
      const itemId = id();
      store.recordCondition(itemId, {
        condition: data.condition as string,
        evidence: data.evidence as string,
        by: data.by as string,
        ...(data.via !== undefined ? { via: data.via as string } : {}),
      });
      result = withClosure(itemId);
    } else if (action === 'confirm') {
      const data = input();
      const itemId = id();
      store.confirmDelegated(itemId, {
        condition: data.condition as string,
        authorizedBy: data.authorizedBy as string,
        by: data.by as string,
      });
      result = store.get(itemId);
    } else if (action === 'waive') {
      const data = input();
      const itemId = id();
      store.waiveDelegated(itemId, {
        condition: data.condition as string,
        authorizedBy: data.authorizedBy as string,
        by: data.by as string,
        reason: data.reason as string,
      });
      result = store.get(itemId);
    } else if (action === 'relabel') {
      const data = input();
      const itemId = id();
      store.relabelUserCondition(itemId, {
        condition: data.condition as string,
        label: data.label as string,
        text: data.text as string,
        reason: data.reason as string,
        by: data.by as string,
      });
      result = store.get(itemId);
    } else if (action === 'unrecord') {
      const data = input();
      const itemId = id();
      store.unrecordDelegated(itemId, {
        condition: data.condition as string,
        by: data.by as string,
        reason: data.reason as string,
      });
      result = store.get(itemId);
    } else if (action === 'transfer') {
      const data = input();
      const itemId = id();
      store.transferCondition(itemId, {
        condition: data.condition as string,
        to: data.to as string,
        reason: data.reason as string,
        by: data.by as string,
      });
      result = withClosure(itemId);
    } else if (action === 'absorb') {
      const data = input();
      result = store.absorb(id(), { into: data.into as string, reason: data.reason as string, by: data.by as string });
    } else if (action === 'migrate-conditions') {
      const data = value('--input') ? input() : {};
      const decisions = (data.decisions ?? {}) as Parameters<typeof store.conditionMigration>[0];
      result = argv.includes('--apply')
        ? store.migrateConditions({ approvedBy: data.approvedBy as string, decisions })
        : store.conditionMigration(decisions);
    } else if (action === 'amend') {
      const data = input();
      result = store.amend(id(), data.item as NewWorkItem, data.reason as string, {
        invalidateVerification: data.invalidateVerification === true,
      });
    } else if (action === 'transition') {
      const data = input();
      const itemId = id();
      if (data.status === 'withdrawn' && data.withdrawal === undefined && store.get(itemId).item.kind !== 'mainline')
        throw new Error(
          'Say why with withdrawal: obsolete, mistaken, abandoned or duplicate; use absorb for a merged item',
        );
      result = store.transition(
        itemId,
        data.status as ItemStatus,
        data.reason as string,
        data.authorizedBy as string | undefined,
        data.withdrawal as WithdrawalKind | undefined,
        data.revisitAt as string | undefined,
      );
    } else if (action === 'mainline') {
      const view = store.mainlines({ all: argv.includes('--all') });
      if (!argv.includes('--json')) {
        console.log(formatMainlineView(view));
        return 0;
      }
      result = view;
    } else if (action === 'mainline-rank') {
      const data = input();
      result = store.rankMainline(
        data.id as string,
        data.rank as number,
        data.authorizedBy as string,
        data.reason as string,
      );
    } else if (action === 'mainline-declare') {
      const data = input();
      result = store.declareMainline(id(), data.authorizedBy as string, data.reason as string);
    } else if (action === 'mainline-assign') {
      const data = input();
      if (data.mainline !== null && typeof data.mainline !== 'string')
        throw new Error('mainline must be a mainline ID or null');
      result = store.assignMainline(id(), data.mainline, data.reason as string);
    } else if (action === 'parent-set') {
      const data = input();
      if (data.parent !== null && typeof data.parent !== 'string') throw new Error('parent must be an item ID or null');
      result = store.setParent(id(), data.parent, data.reason as string);
    } else if (action === 'migrate-parents') {
      const data = value('--input') ? input() : {};
      result = argv.includes('--revert')
        ? store.revertParentMigration({ approvedBy: data.approvedBy as string })
        : argv.includes('--apply')
          ? store.migrateParents({ approvedBy: data.approvedBy as string })
          : store.parentMigration();
    } else if (action === 'classify') {
      const data = input();
      const classification: WorkItemClassification = {};
      if (data.moduleKey !== undefined) {
        if (typeof data.moduleKey === 'string') requireDesignModule(root, data.moduleKey);
        classification.moduleKey = data.moduleKey as string | null;
      }
      if (data.scope !== undefined) classification.scope = data.scope as WorkItemClassification['scope'];
      if (data.review !== undefined) {
        if (data.review === null) classification.review = null;
        else {
          const reviewer =
            typeof data.session === 'string'
              ? { agent: data.agent as string, session: data.session }
              : issueSession(data, root);
          classification.review = {
            ...(data.review as Omit<NonNullable<WorkItemClassification['review']>, 'reviewer'>),
            reviewer,
          };
        }
      }
      result = store.classify(id(), classification, data.reason as string);
    } else if (action === 'mainline-apply') {
      const dryRun = argv.includes('--dry-run');
      result = { dryRun, actions: applyMainlinePlan(store, input(), { dryRun }) };
    } else if (action === 'next') {
      const role = value('--role') ?? 'implementation';
      if (role !== 'implementation' && role !== 'verification') throw new Error('Invalid role');
      result = store
        .eligible(role)
        .slice(0, 1)
        .map((item) => (full ? store.get(item.id) : store.view(item.id)));
    } else if (action === 'claim') {
      const data = input() as unknown as Parameters<typeof store.claim>[0];
      const registered = loadTopicsState(root).topics.some(
        (topic) => topic.slug === data.topic && topic.status !== 'closed',
      );
      if (!registered) throw new Error('Claim a workflow topic in this checkout before claiming an item');
      if (path.resolve(data.worktree) !== path.resolve(root))
        throw new Error('Execution worktree must match the invoking checkout');
      result = store.claim(data);
    } else if (action === 'extend') {
      const data = input();
      result = store.extendExecution(id(), {
        minutes: data.minutes as number,
        reason: data.reason as string,
        session: data.session as string,
      });
    } else if (action === 'retract') {
      const data = input();
      result = store.retractExecution(id(), { reason: data.reason as string, by: data.by as string });
    } else if (action === 'correct') {
      result = store.correctExecution(id(), input() as unknown as Parameters<typeof store.correctExecution>[1]);
    } else if (action === 'report' || action === 'submit') {
      const data = input();
      const report = data.report as ExecutionReport;
      const executionId = action === 'submit' ? activeExecution(id(), 'implementation').id : id();
      const [execution] = store.executions({ id: executionId });
      if (!execution) throw new Error(`Unknown execution: ${executionId}`);
      if (report?.revision) {
        if (!/^[a-f0-9]{40}$/.test(report.revision)) throw new Error('A full report revision is required');
        git('cat-file', '-e', `${report.revision}^{commit}`);
        if (execution.role === 'verification' && data.blocked !== true) {
          if (fs.realpathSync(execution.worktree) !== fs.realpathSync(root))
            throw new Error('Submit verification from its recorded checkout');
          const head = git('rev-parse', 'HEAD');
          if (head !== report.revision) throw new Error('Verification must describe the invoking checkout HEAD');
          if (report.verdict !== 'fail') {
            execFileSync('git', ['diff', '--quiet', 'HEAD'], { cwd: root, stdio: 'pipe' });
            const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
              cwd: root,
              encoding: 'utf8',
            }).trim();
            if (untracked)
              throw new Error(
                'Success report requires a clean checkout including untracked files; keep report input outside the checkout',
              );
          }
        }
      }
      const finished = store.finish(executionId, report, data.blocked === true);
      result = execution.role === 'verification' ? withClosure(finished.item.id) : finished;
    } else if (action === 'complete' || action === 'close') {
      const data = input();
      const sha = data.integratedRevision;
      if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Full integratedRevision required');
      const handoffTo = data.proposalHandoff;
      if (handoffTo !== undefined && typeof handoffTo !== 'string')
        throw new Error('proposalHandoff must be an item ID');
      result = closeItem(id(), sha, handoffTo, true);
    } else if (action === 'compact-history') {
      result = argv.includes('--apply')
        ? store.compactHistory({ approvedBy: input().approvedBy as string })
        : store.historyCompaction();
    } else if (action === 'remap-revisions') result = remapRevisions(store, root, value('--input') ? input() : {});
    else if (action === 'recover') result = store.recoverExpired();
    else if (action === 'checkin') {
      const machine = localMachineName();
      result = { machine, desks: store.checkIn({ machine }) };
    } else if (action === 'migrate') result = migrateLegacy(store, developmentRoot(root));
    else if (action === 'archive') {
      const archived = await syncReports(store, root);
      result = archived;
      if (archived.failed.length) {
        console.log(JSON.stringify({ ok: false, result }, null, 2));
        return 1;
      }
    } else if (action === 'packet') {
      const itemId = id();
      const role = (value('--role') ?? 'implementation') as WorkExecution['role'];
      if (!['implementation', 'verification'].includes(role)) throw new Error('Invalid role');
      const detail = full ? store.get(itemId) : undefined;
      result = {
        item: detail ? detail.item : store.view(itemId),
        role,
        previous: detail
          ? detail.executions.slice(-2)
          : store
              .executionPage(itemId, { limit: 2 })
              .items.reverse()
              .map((execution) => store.executionView(execution.id)),
        instructions:
          role === 'implementation'
            ? 'Work from this item, referenced design and applicable repository rules. Use approved defaults without asking again. Claim before editing. Select checks for changed behavior and risk; reuse existing coverage and add tests only for concrete gaps. Rehearse affected runtime scenarios only when needed, and preserve revision, environment and actual results for the independent verifier. Do not add review skills or automatic adversarial rounds. Submit a report when done; submit partial:true with remaining when only part is done, or pause with the reason when waiting on someone.'
            : 'Use one independent verifier for this item. Read the open code conditions, actual implementation commit and existing test, rehearsal and PR review evidence. Independently judge whether the evidence applies to this revision, dependencies and environment; reuse applicable evidence and run only missing or affected checks. Rehearsal may be part of this verification, not an additional full pass. Do not use review skills or duplicate reviews. Add a targeted reviewer or adversarial check only for a specific unresolved risk with a stopping condition. Record conditions:[{id,met,evidence}] for each with exact evidence for the reviewed revision; production and user conditions are not yours to record. Do not accept the implementation summary as proof.',
      };
    } else throw new Error('Unknown action. Run pnpm workflow work-items help for commands and input fields.');
    const bounded = !full && (READ_VIEWS.has(action) || WRITES.has(action));
    if (bounded && WRITES.has(action)) result = writeDigest(result, store);
    console.log(bounded ? JSON.stringify({ ok: true, result }) : JSON.stringify({ ok: true, result }, null, 2));
    return 0;
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2));
    return 2;
  } finally {
    openedStore?.close();
  }
}
