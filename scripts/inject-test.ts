/**
 * inject-test — bypass channel E2E tester.
 *
 * Injects a synthetic inbound message into a LIVE wired channel via the CLI
 * admin socket (`data/cli.sock` `to`-frame), so the target group's REAL
 * agent/provider/container runs a turn exactly as if the message arrived from
 * the real chat app — without anyone manually typing in Telegram/etc.
 *
 * Why this exists: channel fixes must be self-verified by injection BEFORE
 * asking a human to test on the real app. We were repeatedly shipping partial
 * fixes and blocking on a manual TG send to find out they didn't work. See
 * memory `feedback-channel-test-inject-before-manual`.
 *
 * Mechanism (all verified against the running host):
 *   - cli.ts `to`-path builds a real InboundEvent {channelType,platformId,
 *     threadId} from `to` and calls routeInbound — one-shot, does NOT evict an
 *     active terminal chat (cli.ts:201-226).
 *   - Topic-bound (logical-channel) agents engage unconditionally; the only
 *     gate is accessGate on the resolved sender (router.ts:758-862). So we
 *     impersonate the channel's real sender id to clear it.
 *   - `reply_to` redirects the reply: deliveryAddrFor(event)=event.replyTo.
 *     Non-live runs use a random host-internal capture address. The owner-only
 *     CLI socket registers it against the exact inbound message ID; delivery
 *     marks matching replies delivered without calling a channel adapter.
 *   - PASS requires both a reply row in outbound.db AND final
 *     delivered.status='delivered'. A cancelled row is an immediate failure.
 *
 * Usage:
 *   pnpm exec tsx scripts/inject-test.ts <channel> "<message>" [flags]
 *
 *   <channel>  logical-channel id/name (e.g. qa, qa2) OR an explicit endpoint
 *              channelType:platformId[:threadId].
 *   --live           send the reply through Telegram, redirected to the
 *                    configured qa_generic_test_channel (never the tested channel)
 *   --timeout=SEC    max wait for a reply (default 200; codex turns are slow)
 *   --as=ID          impersonation sender id (default: latest real sender seen
 *                    on the channel; e.g. telegram:1000000001)
 *   --name=NAME      impersonation display name (default: latest real sender)
 *   --json           machine-readable result line
 */
import net from 'net';
import { randomUUID, createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { DATA_DIR } from '../src/shared/config.js';
import Database from 'better-sqlite3';

import {
  isReplyToInjectedInbound,
  replyAddressForInjectTest,
  resolveLiveTestReceiver,
  injectAcknowledgementTimeoutMs,
  hasInjectReplyPayload,
} from '../src/shared/inject-test-live-target.js';
import {
  STALE_RUNTIME_LEARNING_SUPPRESSION_ID,
  testDeliveryCaptureAddress,
} from '../src/core/delivery/test-delivery-capture.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CENTRAL_DB = path.join(DATA_DIR, 'v2.db');
const SESSIONS_DIR = path.join(DATA_DIR, 'v2-sessions');
const CLI_SOCK = path.join(DATA_DIR, 'cli.sock');

type Endpoint = { channelType: string; platformId: string; threadId: string | null };
type Target = Endpoint & { agentGroupId: string; logicalChannelId: string | null };

function die(msg: string): never {
  console.error(`inject-test: ${msg}`);
  process.exit(2);
}

function openRo(file: string): Database.Database {
  return new Database(file, { readonly: true, fileMustExist: true });
}

function resolveTarget(channelArg: string): Target {
  const db = openRo(CENTRAL_DB);
  try {
    const lc = db
      .prepare(
        `SELECT lc.id AS lcId, lc.agent_group_id AS ag, b.channel_type AS ct,
                b.platform_id AS pid, b.thread_id AS tid
           FROM logical_channels lc
           JOIN logical_channel_bindings b ON b.logical_channel_id = lc.id
          WHERE (lc.id = ? OR lc.name = ?) AND b.role = 'primary'
          LIMIT 1`,
      )
      .get(channelArg, channelArg) as
      { lcId: string; ag: string; ct: string; pid: string; tid: string | null } | undefined;
    if (lc) {
      return {
        channelType: lc.ct,
        platformId: lc.pid,
        threadId: lc.tid,
        agentGroupId: lc.ag,
        logicalChannelId: lc.lcId,
      };
    }

    const firstColon = channelArg.indexOf(':');
    if (firstColon > 0) {
      const channelType = channelArg.slice(0, firstColon);
      const rest = channelArg.slice(firstColon + 1);
      const bind = db
        .prepare(
          `SELECT lc.id AS lcId, lc.agent_group_id AS ag, b.platform_id AS pid, b.thread_id AS tid
             FROM logical_channel_bindings b
             JOIN logical_channels lc ON lc.id = b.logical_channel_id
            WHERE b.channel_type = ?`,
        )
        .all(channelType) as Array<{ lcId: string; ag: string; pid: string; tid: string | null }>;
      const match = bind.find((r) => rest === r.pid || rest === `${r.pid}:${r.tid ?? ''}` || (r.tid && rest === r.tid));
      if (match) {
        return {
          channelType,
          platformId: match.pid,
          threadId: match.tid,
          agentGroupId: match.ag,
          logicalChannelId: match.lcId,
        };
      }
      die(`could not resolve endpoint "${channelArg}" to a wired group — pass a logical channel id/name (e.g. qa2)`);
    }
    die(`unknown channel "${channelArg}" — not a logical channel id/name`);
  } finally {
    db.close();
  }
}

function latestSender(agentGroupId: string): { senderId: string | null; name: string | null } {
  const agDir = path.join(SESSIONS_DIR, agentGroupId);
  if (!fs.existsSync(agDir)) return { senderId: null, name: null };
  let best: { ts: string; senderId: string; name: string } | null = null;
  for (const sid of fs.readdirSync(agDir)) {
    const inbound = path.join(agDir, sid, 'inbound.db');
    if (!fs.existsSync(inbound)) continue;
    try {
      const db = openRo(inbound);
      try {
        const rows = db
          .prepare(`SELECT content, timestamp FROM messages_in ORDER BY seq DESC LIMIT 25`)
          .all() as Array<{ content: string; timestamp: string }>;
        for (const r of rows) {
          try {
            const c = JSON.parse(r.content);
            const uid = c?.sender?.user_id;
            if (typeof uid === 'string' && uid.length > 0) {
              if (!best || r.timestamp > best.ts) {
                best = { ts: r.timestamp, senderId: uid, name: c?.sender?.display_name ?? uid };
              }
              break;
            }
          } catch {}
        }
      } finally {
        db.close();
      }
    } catch {}
  }
  return best ? { senderId: best.senderId, name: best.name } : { senderId: null, name: null };
}

type Baseline = Map<string, number>;

function snapshotOutbound(agentGroupId: string): Baseline {
  const agDir = path.join(SESSIONS_DIR, agentGroupId);
  const out: Baseline = new Map();
  if (!fs.existsSync(agDir)) return out;
  for (const sid of fs.readdirSync(agDir)) {
    const ob = path.join(agDir, sid, 'outbound.db');
    if (!fs.existsSync(ob)) continue;
    try {
      const db = openRo(ob);
      try {
        const row = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM messages_out`).get() as { m: number };
        out.set(sid, row.m);
      } finally {
        db.close();
      }
    } catch {
      out.set(sid, 0);
    }
  }
  return out;
}

type Reply = {
  sessionId: string;
  messageId: string;
  seq: number;
  kind: string;
  text: string;
  files: Array<{ filename: string; bytes: number; sha256: string; path: string }>;
  sessionReset: boolean;
  channelType: string | null;
  ts: string;
  deliveryStatus: string | null;
  deliveryError: string | null;
  deliveryPlatformMessageId: string | null;
  deliveryChannelType: string | null;
  deliveryPlatformId: string | null;
  deliveryThreadId: string | null;
  inReplyTo: string | null;
};

function collectHostDirectReplies(
  inbound: Database.Database,
  sid: string,
  capturePlatformId: string | null,
  seen: Set<string>,
): Reply[] {
  if (!capturePlatformId) return [];
  const rows = inbound
    .prepare(
      `SELECT message_out_id, status, last_error, delivered_at
         FROM delivered WHERE platform_message_id = ? ORDER BY delivered_at ASC`,
    )
    .all(capturePlatformId) as Array<{
    message_out_id: string;
    status: string;
    last_error: string | null;
    delivered_at: string;
  }>;
  const out: Reply[] = [];
  for (const r of rows) {
    if (seen.has(r.message_out_id)) continue;
    out.push({
      sessionId: sid,
      messageId: r.message_out_id,
      seq: -1,
      kind: 'chat',
      text: `(host-direct message ${r.message_out_id})`,
      files: [],
      sessionReset: false,
      channelType: null,
      ts: r.delivered_at,
      deliveryStatus: r.status,
      deliveryError: r.last_error,
      deliveryPlatformMessageId: capturePlatformId,
      deliveryChannelType: 'nanoclaw-test-capture',
      deliveryPlatformId: capturePlatformId,
      deliveryThreadId: null,
      inReplyTo: null,
    });
  }
  return out;
}

function collectNewReplies(agentGroupId: string, baseline: Baseline, capturePlatformId: string | null): Reply[] {
  const agDir = path.join(SESSIONS_DIR, agentGroupId);
  const replies: Reply[] = [];
  if (!fs.existsSync(agDir)) return replies;
  for (const sid of fs.readdirSync(agDir)) {
    const ob = path.join(agDir, sid, 'outbound.db');
    const ib = path.join(agDir, sid, 'inbound.db');
    if (!fs.existsSync(ob)) continue;
    const since = baseline.get(sid) ?? 0;
    try {
      const db = openRo(ob);
      try {
        const cols = (db.prepare(`PRAGMA table_info(messages_out)`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        );
        const hasCt = cols.includes('channel_type');
        const rows = db
          .prepare(
            `SELECT id, seq, kind, content, timestamp, in_reply_to${hasCt ? ', channel_type' : ''}
               FROM messages_out WHERE seq > ? ORDER BY seq ASC`,
          )
          .all(since) as Array<{
          id: string;
          seq: number;
          kind: string;
          content: string;
          timestamp: string;
          in_reply_to: string | null;
          channel_type?: string;
        }>;
        let inbound: Database.Database | null = null;
        let deliveryStmt: Database.Statement | null = null;
        try {
          if (fs.existsSync(ib)) {
            inbound = openRo(ib);
            deliveryStmt = inbound.prepare(
              `SELECT status, last_error, platform_message_id, channel_type, platform_id, thread_id
                 FROM delivered WHERE message_out_id = ? LIMIT 1`,
            );
          }
        } catch {
          inbound?.close();
          inbound = null;
          deliveryStmt = null;
        }
        for (const r of rows) {
          let text = '';
          const files: Reply['files'] = [];
          let sessionReset = false;
          try {
            const c = JSON.parse(r.content);
            text = typeof c?.text === 'string' ? c.text : r.content;
            sessionReset = c?.sessionReset === true;
            if (Array.isArray(c?.files) && /^[a-zA-Z0-9_-]+$/.test(r.id)) {
              const root = path.join(agDir, sid, 'outbox', r.id);
              for (const filename of c.files) {
                if (typeof filename !== 'string' || filename !== path.basename(filename)) continue;
                const file = path.join(root, filename);
                try {
                  const rootStat = fs.lstatSync(root);
                  if (
                    !rootStat.isDirectory() ||
                    rootStat.isSymbolicLink() ||
                    fs.realpathSync(root) !== path.join(fs.realpathSync(path.join(agDir, sid)), 'outbox', r.id)
                  )
                    continue;
                  const stat = fs.lstatSync(file);
                  if (
                    !stat.isFile() ||
                    stat.isSymbolicLink() ||
                    stat.size === 0 ||
                    !fs.realpathSync(file).startsWith(fs.realpathSync(root) + path.sep)
                  )
                    continue;
                  files.push({
                    filename,
                    bytes: stat.size,
                    sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
                    path: file,
                  });
                } catch {}
              }
            }
          } catch {
            text = r.content;
          }
          const delivery = deliveryStmt?.get(r.id) as
            | {
                status: string;
                last_error: string | null;
                platform_message_id: string | null;
                channel_type: string | null;
                platform_id: string | null;
                thread_id: string | null;
              }
            | undefined;
          if (delivery?.platform_message_id === STALE_RUNTIME_LEARNING_SUPPRESSION_ID) continue;
          replies.push({
            sessionId: sid,
            messageId: r.id,
            seq: r.seq,
            kind: r.kind,
            text,
            files,
            sessionReset,
            channelType: r.channel_type ?? null,
            ts: r.timestamp,
            deliveryStatus: delivery?.status ?? null,
            deliveryError: delivery?.last_error ?? null,
            deliveryPlatformMessageId: delivery?.platform_message_id ?? null,
            deliveryChannelType: delivery?.channel_type ?? null,
            deliveryPlatformId: delivery?.platform_id ?? null,
            deliveryThreadId: delivery?.thread_id ?? null,
            inReplyTo: r.in_reply_to,
          });
        }
        if (inbound) {
          const seen = new Set(replies.map((r) => r.messageId));
          replies.push(...collectHostDirectReplies(inbound, sid, capturePlatformId, seen));
        }
        inbound?.close();
      } finally {
        db.close();
      }
    } catch {}
  }
  return replies.sort((a, b) => a.ts.localeCompare(b.ts));
}

function isClearCommandText(text: string): boolean {
  return /^\/clear(@[a-z0-9_]+)?(\s|$)/i.test(text.trimStart());
}

function resolveLiveTestReplyTo() {
  const db = openRo(CENTRAL_DB);
  try {
    return resolveLiveTestReceiver(db);
  } finally {
    db.close();
  }
}

function isDeliveredTo(reply: Reply, address: Endpoint): boolean {
  return (
    reply.deliveryChannelType === address.channelType &&
    reply.deliveryPlatformId === address.platformId &&
    reply.deliveryThreadId === address.threadId
  );
}

function recentDrops(target: Target): string[] {
  try {
    const db = openRo(CENTRAL_DB);
    try {
      const rows = db
        .prepare(
          `SELECT reason, sender_name, user_id, created_at
             FROM dropped_messages
            WHERE agent_group_id = ? OR platform_id = ?
            ORDER BY rowid DESC LIMIT 5`,
        )
        .all(target.agentGroupId, target.platformId) as Array<{
        reason: string;
        sender_name: string | null;
        user_id: string | null;
        created_at: string;
      }>;
      return rows.map((r) => `${r.created_at}  reason=${r.reason} sender=${r.sender_name ?? r.user_id ?? '?'}`);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

const RUNTIME_LOG_TAIL_BYTES = 512 * 1024;

function tailRuntimeLog(agentGroupId: string, n = 40): string[] {
  const candidates = ['nanoclaw.error.log', 'nanoclaw.log'].map((f) => path.join(REPO_ROOT, 'logs', f));
  const lines: string[] = [];
  for (const logFile of candidates) {
    if (!fs.existsSync(logFile)) continue;
    try {
      const size = fs.statSync(logFile).size;
      const start = Math.max(0, size - RUNTIME_LOG_TAIL_BYTES);
      const fd = fs.openSync(logFile, 'r');
      try {
        const buf = Buffer.alloc(size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        lines.push(...buf.toString('utf8').split('\n'));
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
  }
  if (lines.length === 0) return [];
  const hits = lines.filter((l) => l.includes(agentGroupId)).slice(-n);
  return hits.length > 0 ? hits : lines.slice(-n);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function injectFrame(frame: Record<string, unknown>, acknowledgementTimeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(CLI_SOCK);
    let settled = false;
    let buffer = '';
    const timeout = setTimeout(
      () => finish(new Error('CLI socket did not acknowledge the routed inbound message')),
      acknowledgementTimeoutMs,
    );

    function finish(result: string | Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      sock.end();
      if (typeof result === 'string') resolve(result);
      else reject(result);
    }

    sock.on('error', (err) => finish(err));
    sock.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try {
          const receipt = JSON.parse(line) as { ok?: unknown; inboundMessageId?: unknown; error?: unknown };
          if (receipt.ok === true && typeof receipt.inboundMessageId === 'string')
            return finish(receipt.inboundMessageId);
          if (receipt.ok === false)
            return finish(new Error(typeof receipt.error === 'string' ? receipt.error : 'inbound routing failed'));
        } catch {}
      }
    });
    sock.on('connect', () => {
      sock.write(JSON.stringify(frame) + '\n');
    });
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  for (const a of argv) {
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
      else flags.set(a.slice(2), 'true');
    } else positionals.push(a);
  }
  const channelArg = positionals[0];
  const message = positionals.slice(1).join(' ');
  const respondTo = flags.get('respond');
  if (!channelArg || (!message && !respondTo)) {
    die(
      'usage: pnpm exec tsx scripts/inject-test.ts <channel> "<message>" [--live] [--timeout=200] [--as=ID] [--name=NAME] [--json]\n' +
        '   or: pnpm exec tsx scripts/inject-test.ts <channel> --respond=<questionId> [--value=approve] [--as=ID] [--json]',
    );
  }
  if (!fs.existsSync(CLI_SOCK)) die(`CLI socket not found at ${CLI_SOCK} — is the host running?`);

  if (respondTo) {
    const target = resolveTarget(channelArg);
    const detected = latestSender(target.agentGroupId);
    const responder = flags.get('as') ?? detected.senderId ?? undefined;
    if (!responder) die('no sender id available; pass --as=<userId>');
    await injectFrame({ respond_to: respondTo, value: flags.get('value') ?? 'approve', senderId: responder });
    const result = { ok: true, mode: 'respond', questionId: respondTo, value: flags.get('value') ?? 'approve' };
    if (flags.get('json') === 'true') console.log(JSON.stringify(result));
    else console.log(`inject-test → responded ${respondTo} = ${result.value} as ${responder}`);
    return;
  }

  const live = flags.get('live') === 'true';
  const asJson = flags.get('json') === 'true';
  const timeoutMs = Number(flags.get('timeout') ?? '200') * 1000;

  const target = resolveTarget(channelArg);
  const detected = latestSender(target.agentGroupId);
  const senderId = flags.get('as') ?? detected.senderId ?? undefined;
  const senderName = flags.get('name') ?? detected.name ?? 'inject-test';

  const baseline = snapshotOutbound(target.agentGroupId);
  const captureAddress = testDeliveryCaptureAddress(randomUUID());
  const liveReceiver = live ? resolveLiveTestReplyTo() : null;
  const replyTo = replyAddressForInjectTest(live, captureAddress, liveReceiver);

  const frame: Record<string, unknown> = {
    text: message,
    to: { channelType: target.channelType, platformId: target.platformId, threadId: target.threadId },
    sender: senderName,
    ...(senderId ? { senderId } : {}),
    reply_to: replyTo,
  };

  console.error(
    `inject-test → ${channelArg} [${target.agentGroupId}] ` +
      `endpoint=${target.channelType}:${target.platformId}${target.threadId ? ` thread=${target.threadId}` : ''} ` +
      `as=${senderId ?? '(cli default)'} ` +
      `reply=${
        live
          ? `LIVE→${liveReceiver!.logicalChannelId}:${replyTo.platformId}${replyTo.threadId ? ` thread=${replyTo.threadId}` : ''}`
          : 'captured→host/internal'
      }`,
  );
  console.error(`  message: ${message}`);

  const t0 = Date.now();
  let inboundMessageId: string;
  try {
    inboundMessageId = await injectFrame(frame, injectAcknowledgementTimeoutMs(timeoutMs));
  } catch (error) {
    console.log(
      JSON.stringify({
        ok: false,
        failureReason: 'inbound acknowledgement unavailable',
        mayHaveBeenAccepted: true,
        agentGroupId: target.agentGroupId,
        testedLogicalChannel: target.logicalChannelId,
        testedEndpoint: frame.to,
        replyTarget: { address: replyTo },
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exitCode = 1;
    return;
  }

  const expectsSessionResetAck = isClearCommandText(message);

  let replies: Reply[] = [];
  while (Date.now() - t0 < timeoutMs) {
    await sleep(2000);
    replies = collectNewReplies(target.agentGroupId, baseline, live ? null : captureAddress.platformId).filter((r) => {
      if (
        r.kind !== 'chat' ||
        !hasInjectReplyPayload(
          r.text,
          r.files.map((f) => f.bytes),
        ) ||
        (!expectsSessionResetAck && r.sessionReset)
      )
        return false;
      if (!isDeliveredTo(r, replyTo)) return false;
      return !live || isReplyToInjectedInbound(r.inReplyTo, inboundMessageId);
    });
    if (replies.some((r) => r.deliveryStatus === 'cancelled')) break;
    if (replies.length > 0 && replies.every((r) => r.deliveryStatus === 'delivered')) break;
    process.stderr.write('.');
  }
  process.stderr.write('\n');

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  const deliveredReplies = replies.filter((r) => r.deliveryStatus === 'delivered');
  const cancelledReplies = replies.filter((r) => r.deliveryStatus === 'cancelled');
  const evidence = {
    mode: live ? 'live-test-channel' : 'host-internal-capture',
    testedLogicalChannel: target.logicalChannelId,
    testedEndpoint: { channelType: target.channelType, platformId: target.platformId, threadId: target.threadId },
    inboundMessageId,
    replyTarget: live
      ? {
          logicalChannelId: liveReceiver!.logicalChannelId,
          logicalChannelName: liveReceiver!.logicalChannelName,
          address: replyTo,
        }
      : { address: replyTo },
  };
  if (deliveredReplies.length > 0 && cancelledReplies.length === 0 && deliveredReplies.length === replies.length) {
    const first = replies[0];
    if (asJson) {
      console.log(
        JSON.stringify({
          ok: true,
          elapsedSec: Number(elapsed),
          agentGroupId: target.agentGroupId,
          ...evidence,
          receipt: {
            messageOutId: first.messageId,
            deliveryStatus: first.deliveryStatus,
            platformMessageId: first.deliveryPlatformMessageId,
            channelType: first.deliveryChannelType,
            platformId: first.deliveryPlatformId,
            threadId: first.deliveryThreadId,
          },
          replies,
        }),
      );
    } else {
      console.log(
        `\n✅ PASS — ${target.agentGroupId} replied and delivered in ${elapsed}s ` +
          `(seq ${first.seq}, delivery=${first.deliveryStatus})\n`,
      );
      for (const r of replies) console.log(`  ┃ ${r.text.replace(/\n/g, '\n  ┃ ')}\n`);
    }
    process.exit(0);
  }

  const failureReason =
    cancelledReplies.length > 0
      ? 'reply delivery cancelled'
      : replies.length > 0
        ? 'reply delivery did not reach a terminal delivered state'
        : 'no reply';
  if (asJson) {
    console.log(
      JSON.stringify({
        ok: false,
        elapsedSec: Number(elapsed),
        agentGroupId: target.agentGroupId,
        ...evidence,
        reason: failureReason,
        replies,
        drops: recentDrops(target),
      }),
    );
  } else {
    console.log(`\n❌ FAIL — ${failureReason} for ${target.agentGroupId} after ${elapsed}s\n`);
    if (replies.length > 0) {
      console.log('  Reply delivery status:');
      for (const r of replies) {
        console.log(
          `    seq=${r.seq} status=${r.deliveryStatus ?? 'pending'}${r.deliveryError ? ` error=${r.deliveryError}` : ''}`,
        );
      }
      console.log('');
    }
    const drops = recentDrops(target);
    if (drops.length > 0) {
      console.log('  Recent dropped_messages (gate rejected the inject?):');
      for (const d of drops) console.log(`    ${d}`);
      console.log('');
    }
    const logLines = tailRuntimeLog(target.agentGroupId);
    if (logLines.length > 0) {
      console.log(`  Runtime log tail (filtered to ${target.agentGroupId}):`);
      for (const l of logLines.slice(-25)) console.log(`    ${l}`);
    }
  }
  process.exit(1);
}

void main();
