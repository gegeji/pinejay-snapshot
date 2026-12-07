import fs from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import {
  SOUL_JUDGEMENT_REASONS,
  SOUL_READ_KINDS,
  type SoulJudgement,
  type SoulReadCall,
} from '@shared/agent-runs-wire.js';
import type { MessageInRow } from '../../core/db/messages-in.js';
import { TIMEZONE } from '../../core/timezone.js';

export const WAKE_PROACTIVE_MARKERS: ReadonlySet<string> = new Set(['soul-wake', 'mail-wake']);
export const WAKE_LOG_DIR = 'wake-judgements';
export const WAKE_LOG_RETENTION_DAYS = 60;

export const NMEM_READ_TOOLS: ReadonlySet<string> = new Set(['thread_search', 'memory_search', 'mem_fs']);
const CONTEXT_TOOLS: ReadonlySet<string> = new Set([
  ...NMEM_READ_TOOLS,
  'read_context_bundle',
  'search_email',
  'read_email',
  'chronicle_query',
  'list_tasks',
]);

export function wakeTask(batch: readonly MessageInRow[]): MessageInRow | null {
  for (const row of batch) {
    if (row.kind !== 'task') continue;
    try {
      const proactive = (JSON.parse(row.content) as { proactive?: unknown }).proactive;
      if (typeof proactive === 'string' && WAKE_PROACTIVE_MARKERS.has(proactive)) return row;
    } catch {}
  }
  return null;
}

export function bareToolName(tool: string): string {
  const parts = tool.split('__');
  return parts[parts.length - 1] ?? tool;
}

export class WakeReadCalls {
  private calls = new Map<string, { calls: number; failed: number }>();

  record(event: { toolName: string; status?: string }): void {
    try {
      const tool = bareToolName(event.toolName);
      if (!CONTEXT_TOOLS.has(tool)) return;
      const entry = this.calls.get(tool) ?? { calls: 0, failed: 0 };
      entry.calls += 1;
      if (event.status === 'failure') entry.failed += 1;
      this.calls.set(tool, entry);
    } catch {}
  }

  reset(): void {
    this.calls = new Map();
  }

  list(): SoulReadCall[] {
    return [...this.calls.entries()]
      .map(([tool, entry]) => ({ tool, calls: entry.calls, failed: entry.failed }))
      .sort((a, b) => a.tool.localeCompare(b.tool));
  }

  triedNmem(): boolean {
    for (const [tool, entry] of this.calls) if (NMEM_READ_TOOLS.has(tool) && entry.calls > 0) return true;
    return false;
  }
}

const judgementBlock = z.object({
  decision: z.enum(['sent', 'not-sent']),
  reason: z.enum(SOUL_JUDGEMENT_REASONS),
  note: z.string().trim().min(1).max(400),
  basis: z
    .array(
      z.object({
        kind: z.enum(SOUL_READ_KINDS),
        id: z.coerce.string().trim().min(1).max(200),
        label: z.string().trim().max(300).default(''),
      }),
    )
    .max(60)
    .default([]),
  read: z.partialRecord(z.enum(SOUL_READ_KINDS), z.int().min(0).max(10_000)).default({}),
});

const BLOCK = /```judgement\s*\n([\s\S]*?)\n```/;

export function parseJudgement(
  resultText: string | null,
  calls: SoulReadCall[],
): { judgement: SoulJudgement } | { error: string } {
  if (!resultText) return { error: 'the turn ended without text' };
  const blocks = [...resultText.matchAll(new RegExp(BLOCK.source, 'g'))];
  const last = blocks.at(-1);
  if (!last) return { error: 'no judgement block' };
  let raw: unknown;
  try {
    raw = JSON.parse(last[1]!);
  } catch (err) {
    return { error: `judgement block is not JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = judgementBlock.safeParse(raw);
  if (!parsed.success) return { error: `judgement block does not match: ${parsed.error.issues[0]?.message ?? ''}` };
  return { judgement: { ...parsed.data, calls } };
}

function localParts(now: Date, timezone: string): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

export function appendWakeJudgement(input: {
  workspace: string;
  taskId: string;
  text: string;
  now?: Date;
  timezone?: string;
}): string {
  const now = input.now ?? new Date();
  const timezone = input.timezone ?? TIMEZONE;
  const { date, time } = localParts(now, timezone);
  const dir = path.join(input.workspace, WAKE_LOG_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${date}.md`);
  const entry = `## ${time} ${input.taskId}\n\n${input.text.trim()}\n\n`;
  fs.appendFileSync(file, fs.existsSync(file) ? entry : `# Wake judgements ${date}\n\n${entry}`);
  const cutoff = localParts(new Date(now.getTime() - WAKE_LOG_RETENTION_DAYS * 86_400_000), timezone).date;
  for (const name of fs.readdirSync(dir)) {
    const match = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(name);
    if (match && match[1]! < cutoff) fs.rmSync(path.join(dir, name), { force: true });
  }
  return file;
}
