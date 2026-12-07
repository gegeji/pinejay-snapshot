import fs from 'fs';
import path from 'path';

import {
  type AppServer,
  type JsonRpcNotification,
  type ThreadParams,
  readJsonLines,
  sendCodexRequest,
  startOrResumeCodexThread,
} from './codex-app-server.js';
import { createProviderLogger } from './provider-log.js';

const log = createProviderLogger('codex-handoff');

const MIB = 1_048_576;

export const DEFAULT_HANDOFF_BYTES = 24 * MIB;

export function codexHandoffBytes(env: NodeJS.ProcessEnv = process.env): number {
  const bytes = Number(env.CODEX_TRANSCRIPT_HANDOFF_BYTES);
  return Number.isFinite(bytes) && bytes > 0 ? bytes : DEFAULT_HANDOFF_BYTES;
}

export function isUnsafeToResume(rolloutPath: string | null, handoffBytes: number): boolean {
  if (!rolloutPath) return false;
  try {
    return fs.statSync(rolloutPath).size > 2 * handoffBytes;
  } catch {
    return false;
  }
}

export function findCodexRolloutPath(codexHome: string, threadId: string): string | null {
  const stack = [path.join(codexHome, 'sessions')];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith(`${threadId}.jsonl`)) return full;
    }
  }
  return null;
}

export function handoffReason(rolloutPath: string | null, maxBytes: number): string | null {
  if (!rolloutPath) return null;
  let size: number;
  try {
    size = fs.statSync(rolloutPath).size;
  } catch {
    return null;
  }
  return size > maxBytes ? `transcript ${(size / MIB).toFixed(1)}MB > ${(maxBytes / MIB).toFixed(0)}MB` : null;
}

type ResponseItem = Record<string, unknown>;

const CONTEXT_PREFIXES = ['<environment_context>', '<user_instructions>', '# AGENTS.md instructions'];

export function isInitialContextItem(item: ResponseItem): boolean {
  if (item.role === 'developer' || item.role === 'system' || item.type === 'additional_tools') return true;
  if (item.type !== 'message' || item.role !== 'user' || !Array.isArray(item.content)) return false;
  const first = (item.content as { text?: unknown }[]).find((part) => typeof part?.text === 'string');
  const text = typeof first?.text === 'string' ? first.text.trimStart() : '';
  return CONTEXT_PREFIXES.some((prefix) => text.startsWith(prefix));
}

export function isUnverifiableItem(item: ResponseItem): boolean {
  return typeof item.encrypted_content === 'string' && (typeof item.id !== 'string' || item.id === '');
}

export interface ModelVisibleHistory {
  items: ResponseItem[];
  compactions: number;
}

export function readModelVisibleHistory(rolloutPath: string): Promise<ModelVisibleHistory> {
  return new Promise((resolve, reject) => {
    let items: ResponseItem[] = [];
    let compactions = 0;
    const stream = fs.createReadStream(rolloutPath);
    const reader = readJsonLines(stream, (line) => {
      if (!line.includes('"compacted"') && !line.includes('"response_item"')) return;
      let entry: { type?: unknown; payload?: unknown };
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      const payload = entry.payload as Record<string, unknown> | undefined;
      if (!payload || typeof payload !== 'object') return;
      if (entry.type === 'compacted') {
        compactions += 1;
        const replacement = Array.isArray(payload.replacement_history)
          ? (payload.replacement_history as ResponseItem[])
          : null;
        const summary =
          typeof payload.message === 'string' && payload.message.trim() !== ''
            ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: payload.message }] }]
            : [];
        items = !replacement
          ? summary
          : replacement.some((item) => item.type === 'compaction' && isUnverifiableItem(item))
            ? [...replacement, ...summary]
            : [...replacement];
      } else if (entry.type === 'response_item') {
        items.push(payload);
      }
    });
    stream.on('error', (err) => {
      reader.close();
      reject(err);
    });
    stream.on('end', () => {
      reader.close();
      resolve({
        items: items.filter((item) => !isInitialContextItem(item) && !isUnverifiableItem(item)),
        compactions,
      });
    });
  });
}

export function compactCodexThread(
  server: AppServer,
  threadId: string,
  timeoutMs: number,
  onActivity?: () => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.notificationHandlers.splice(server.notificationHandlers.indexOf(onNotification), 1);
      server.fatalHandlers.splice(server.fatalHandlers.indexOf(finish), 1);
      if (err) reject(err);
      else resolve();
    };
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(new Error(`compaction made no progress for ${timeoutMs}ms`)), timeoutMs);
    };
    function onNotification(notification: JsonRpcNotification): void {
      const params = notification.params as {
        threadId?: string;
        turn?: { status?: string; error?: { message?: string } };
      };
      if (params?.threadId !== threadId) return;
      onActivity?.();
      arm();
      if (notification.method !== 'turn/completed') return;
      const turn = params.turn;
      if (turn?.status === 'completed') finish();
      else finish(new Error(`compaction turn ${turn?.status ?? 'ended'}: ${turn?.error?.message ?? 'no detail'}`));
    }
    server.notificationHandlers.push(onNotification);
    server.fatalHandlers.push(finish);
    arm();
    sendCodexRequest(server, 'thread/compact/start', { threadId }).then(
      (resp) => {
        if (resp.error) finish(new Error(`thread/compact/start failed: ${resp.error.message}`));
      },
      (err: unknown) => finish(err instanceof Error ? err : new Error(String(err))),
    );
  });
}

export interface HandoffOptions {
  threadId: string;
  rolloutPath: string;
  threadParams: ThreadParams;
  timeoutMs: number;
  requireCompaction: boolean;
  onActivity?: () => void;
}

export interface HandoffResult {
  threadId: string;
  items: number;
  compacted: boolean;
}

export async function handOffCodexThread(server: AppServer, options: HandoffOptions): Promise<HandoffResult> {
  let compacted = true;
  try {
    await compactCodexThread(server, options.threadId, options.timeoutMs, options.onActivity);
  } catch (err) {
    if (options.requireCompaction) throw err;
    compacted = false;
    log(
      `Compaction of ${options.threadId} failed, continuing from its last compaction: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const result = await continueFromRollout(server, options);
  return { ...result, compacted };
}

export async function continueFromRollout(
  server: AppServer,
  options: Pick<HandoffOptions, 'threadId' | 'rolloutPath' | 'threadParams'>,
): Promise<Omit<HandoffResult, 'compacted'>> {
  const history = await readModelVisibleHistory(options.rolloutPath);
  if (history.compactions === 0) throw new Error('the transcript holds no compaction to continue from');

  const threadId = await startOrResumeCodexThread(server, undefined, options.threadParams);
  const injected = await sendCodexRequest(server, 'thread/inject_items', { threadId, items: history.items });
  if (injected.error) throw new Error(`thread/inject_items failed: ${injected.error.message}`);
  log(`Handed off ${options.threadId} to ${threadId} with ${history.items.length} item(s)`);
  return { threadId, items: history.items.length };
}
