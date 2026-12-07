/**
 * Re-archive Chronicle chat messages whose fragment was never written.
 *
 * Reads the messages from the Chronicle session's inbound.db, rebuilds the
 * `add-fragment-if-new` command the container queues for each one, and
 * reports whether chronicle.db already has a fragment for it. Nothing is
 * written unless `--apply` is given; then each missing fragment is sent to
 * the running Host's local Chronicle endpoint, which applies it through the
 * single writer with an audit_log row (actor `host-reingest`). The writer
 * deduplicates by source message id, so re-running never adds a second
 * fragment.
 *
 *   pnpm exec tsx scripts/recover-chronicle-fragments.ts --session <sessionId> <messageId>...
 *   pnpm exec tsx scripts/recover-chronicle-fragments.ts --session <sessionId> --apply <messageId>...
 *
 * Options:
 *   --session <id>        Chronicle session id (required)
 *   --agent-group <id>    agent group of the session (default chronicle_agent)
 *   --ids a,b,c           message ids, in addition to positional ids
 *   --timezone <tz>       conversation-date timezone (default: Host TIMEZONE)
 *   --endpoint <url>      Host Chronicle endpoint (default http://127.0.0.1:9877)
 *   --apply               write the missing fragments through the Host
 *   --json                machine-readable output
 */
import fs from 'node:fs';

import Database from 'better-sqlite3';

import { CHRONICLE_DB_PATH, TIMEZONE } from '../src/shared/config.js';
import {
  applyReingest,
  planReingest,
  type ReingestCommand,
  type ReingestItem,
} from '../src/extensions/chronicle/fragment-reingest.js';
import { inboundDbPath, outboundDbPath } from '../src/core/session/session-manager.js';

const DEFAULT_ENDPOINT = 'http://127.0.0.1:9877';
const EXCERPT_CHARS = 24;

interface Args {
  sessionId: string;
  agentGroupId: string;
  messageIds: string[];
  timezone: string;
  endpoint: string;
  apply: boolean;
  json: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    sessionId: '',
    agentGroupId: 'chronicle_agent',
    messageIds: [],
    timezone: TIMEZONE,
    endpoint: DEFAULT_ENDPOINT,
    apply: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = (): string => {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === '--session') args.sessionId = value();
    else if (arg === '--agent-group') args.agentGroupId = value();
    else if (arg === '--ids')
      args.messageIds.push(
        ...value()
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean),
      );
    else if (arg === '--timezone') args.timezone = value();
    else if (arg === '--endpoint') args.endpoint = value().replace(/\/+$/, '');
    else if (arg === '--apply') args.apply = true;
    else if (arg === '--json') args.json = true;
    else args.messageIds.push(arg);
  }
  if (!args.sessionId) throw new Error('--session <sessionId> is required');
  if (args.messageIds.length === 0) throw new Error('give at least one inbound message id');
  return args;
}

function openReadonly(file: string): Database.Database {
  return new Database(file, { readonly: true, fileMustExist: true });
}

function excerpt(item: ReingestItem): string {
  const text = item.command?.argv[0].replace(/\s+/g, ' ') ?? '';
  return text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}…` : text;
}

function plan(args: Args): ReingestItem[] {
  const inbound = openReadonly(inboundDbPath(args.agentGroupId, args.sessionId));
  const outboundPath = outboundDbPath(args.agentGroupId, args.sessionId);
  const outbound = fs.existsSync(outboundPath) ? openReadonly(outboundPath) : null;
  const chronicle = openReadonly(CHRONICLE_DB_PATH);
  try {
    return planReingest({ inbound, outbound, chronicle, messageIds: args.messageIds, timezone: args.timezone });
  } finally {
    inbound.close();
    outbound?.close();
    chronicle.close();
  }
}

function report(items: ReingestItem[]): void {
  for (const item of items) {
    const parts = [
      item.messageId,
      item.status,
      item.timestamp ?? '-',
      item.command ? `date=${item.command.argv[2]}` : null,
      item.existingFragmentId !== null ? `fragment=${item.existingFragmentId}` : null,
      item.matchesQueuedCommand === null ? null : `matches-queued=${item.matchesQueuedCommand}`,
      item.command ? `"${excerpt(item)}"` : null,
    ].filter(Boolean);
    console.log(parts.join('  '));
  }
  const count = (status: ReingestItem['status']) => items.filter((item) => item.status === status).length;
  console.log(
    `missing=${count('missing')} present=${count('present')} not-found=${count('not-found')} not-archived=${count('not-archived')}`,
  );
}

async function postCommand(endpoint: string, command: ReingestCommand) {
  const response = await fetch(`${endpoint}/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(command),
  });
  const body = (await response.json()) as { ok: true; stdout: string } | { ok: false; error: string; code?: string };
  return body;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const before = plan(args);
  if (!args.apply) {
    if (args.json) console.log(JSON.stringify({ mode: 'dry-run', items: before }, null, 2));
    else {
      console.log('=== dry run: nothing written ===');
      report(before);
    }
    return;
  }

  const outcomes = await applyReingest(before, (command) => postCommand(args.endpoint, command));
  const after = plan(args);
  if (args.json) console.log(JSON.stringify({ mode: 'apply', outcomes, items: after }, null, 2));
  else {
    console.log('=== applied through the Host writer ===');
    for (const outcome of outcomes) console.log(`${outcome.messageId}  ${outcome.result}  ${outcome.detail}`);
    report(after);
  }
  if (outcomes.some((outcome) => outcome.result === 'failed')) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
