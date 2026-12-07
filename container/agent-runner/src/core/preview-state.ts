import fs from 'fs';
import path from 'path';

import type { NeutralEventObserver } from '../shared/agent-hooks.js';
import type { NeutralAgentEventType } from '../shared/providers/neutral-events.js';
import { getMaxOutboundSeq, getVisibleChatOutboundSince } from './db/messages-out.js';
import { type DestinationEntry, findByName } from './destinations.js';
import { stripInternalTags, type RoutingContext } from './formatter.js';
import { parseMessageBlocks } from './message-blocks.js';
import { needsDedicatedTurn } from './turn-admission.js';
import type { MessageInRow } from './db/messages-in.js';

export const PREVIEW_STATE_FILE = '.preview-state.json';

export const PREVIEW_MIN_INTERVAL_MS = 1000;

export const PREVIEW_DETAIL_MAX_CODEPOINTS = 60;

const DESCRIBED_TOOLS = new Set(['Bash', 'Task', 'Agent']);

export function previewToolDetail(name: string, input: unknown): string | undefined {
  if (!DESCRIBED_TOOLS.has(name) || typeof input !== 'object' || input === null) return undefined;
  const description = (input as { description?: unknown }).description;
  if (typeof description !== 'string') return undefined;
  const text = description.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  const points = Array.from(text);
  return points.length > PREVIEW_DETAIL_MAX_CODEPOINTS
    ? points.slice(0, PREVIEW_DETAIL_MAX_CODEPOINTS).join('').trimEnd() + '…'
    : text;
}

const MAX_TOOLS = 50;

export interface PreviewDestination {
  channelType: string;
  platformId: string;
  threadId: string | null;
}

export interface PreviewTool {
  id: string;
  /** The tool name as the provider reports it. Never an argument or a result. */
  name: string;
  status: 'running' | 'ok' | 'failed';
  /** The model's own one-line description of a Bash, Task or Agent call. Never the command, prompt or another argument. */
  detail?: string;
}

export interface PreviewState {
  turnId: string;
  /** Starts at 1 and grows by one with every write of the turn. */
  seq: number;
  phase: 'working' | 'done';
  destination: PreviewDestination;
  /** The reply so far, cut by the same block rules as the final message. */
  text: string;
  tools: PreviewTool[];
}

export function previewDestinationForTurn(
  batch: readonly MessageInRow[],
  routing: RoutingContext,
): PreviewDestination | null {
  if (!routing.channelType || !routing.platformId) return null;
  const wakers = batch.filter((message) => message.trigger === 1);
  if (wakers.length === 1 && wakers[0]?.kind === 'task') return null;
  if (batch.some((message) => needsDedicatedTurn(message))) return null;
  if (batch.length > 0 && batch.every((message) => message.kind === 'task')) return null;
  return { channelType: routing.channelType, platformId: routing.platformId, threadId: routing.threadId };
}

function withoutUnfinishedMarkup(text: string): string {
  return stripInternalTags(text)
    .replace(/<internal>[\s\S]*$/, '')
    .replace(/<[^<>]*$/, '')
    .trim();
}

export function filterPreviewText(
  raw: string,
  origin: Pick<PreviewDestination, 'channelType' | 'platformId'>,
  resolveDestination: (name: string) => DestinationEntry | undefined = findByName,
): string {
  const shown: string[] = [];
  const outside: string[] = [];
  let addressed = 0;
  for (const segment of parseMessageBlocks(raw, { includeOpenBlock: true })) {
    if (segment.kind === 'text') {
      outside.push(segment.text);
      continue;
    }
    const dest = resolveDestination(segment.to);
    if (dest) {
      addressed++;
      if (dest.type === 'channel' && dest.channelType === origin.channelType && dest.platformId === origin.platformId) {
        shown.push(segment.body);
      }
    } else if (segment.to === `unknown:${origin.channelType}:${origin.platformId}`) {
      addressed++;
      shown.push(segment.body);
    }
  }
  if (addressed === 0) return withoutUnfinishedMarkup(outside.join(''));
  return shown.map(withoutUnfinishedMarkup).filter(Boolean).join('\n\n');
}

export interface PreviewStateWriterOptions {
  dir: string;
  turnId: string;
  destination: PreviewDestination;
  filter?: (raw: string) => string;
  outbound?: { maxSeq: () => number; hasVisibleSince: (seq: number) => boolean };
  startSeq?: number;
  minIntervalMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  onError?: (message: string) => void;
}

export class PreviewStateWriter {
  private readonly file: string;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly filter: (raw: string) => string;

  private raw = '';
  private tools: PreviewTool[] = [];
  private seq = 0;
  private lastWriteAt: number | null = null;
  private lastWritten: string | null = null;
  private timer: unknown = null;
  private outboundCursor: number;
  private closed = false;

  constructor(private readonly options: PreviewStateWriterOptions) {
    this.file = path.join(options.dir, PREVIEW_STATE_FILE);
    this.minIntervalMs = options.minIntervalMs ?? PREVIEW_MIN_INTERVAL_MS;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.filter = options.filter ?? ((raw) => filterPreviewText(raw, options.destination));
    this.outboundCursor = options.startSeq ?? this.attempt(() => options.outbound?.maxSeq()) ?? 0;
  }

  textDelta(text: string, restart = false): void {
    this.attempt(() => {
      if (this.closed) return;
      this.restartAfterToolSentMessage();
      if (restart) this.raw = '';
      this.raw += text;
      this.schedule();
    });
  }

  toolStarted(id: string, name: string, input?: unknown): void {
    this.attempt(() => {
      if (this.closed) return;
      this.restartAfterToolSentMessage();
      const detail = previewToolDetail(name, input);
      const tool: PreviewTool = { id, name, status: 'running', ...(detail ? { detail } : {}) };
      this.tools = [...this.tools.filter((existing) => existing.id !== id), tool].slice(-MAX_TOOLS);
      this.schedule();
    });
  }

  toolEnded(id: string, name: string, ok: boolean): void {
    this.attempt(() => {
      if (this.closed) return;
      this.restartAfterToolSentMessage();
      const status = ok ? 'ok' : 'failed';
      const known = this.tools.some((tool) => tool.id === id);
      this.tools = known
        ? this.tools.map((tool) => (tool.id === id ? { ...tool, status } : tool))
        : [...this.tools, { id, name, status } as PreviewTool].slice(-MAX_TOOLS);
      this.schedule();
    });
  }

  finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.attempt(() => {
      if (this.timer !== null) this.clearTimer(this.timer);
      this.timer = null;
    });
    if (this.seq === 0 && !this.raw && this.tools.length === 0) return;
    this.attempt(() => this.write('done'));
    this.remove();
  }

  discard(): void {
    this.closed = true;
    this.attempt(() => {
      if (this.timer !== null) this.clearTimer(this.timer);
      this.timer = null;
    });
    this.remove();
  }

  private attempt<T>(step: () => T): T | undefined {
    try {
      return step();
    } catch (error) {
      this.fail(error);
      return undefined;
    }
  }

  private restartAfterToolSentMessage(): void {
    const outbound = this.options.outbound;
    if (!outbound) return;
    try {
      const max = outbound.maxSeq();
      if (max <= this.outboundCursor) return;
      const since = this.outboundCursor;
      this.outboundCursor = max;
      if (outbound.hasVisibleSince(since)) this.raw = '';
    } catch (error) {
      this.fail(error);
    }
  }

  private schedule(): void {
    if (this.timer !== null) return;
    const wait = this.lastWriteAt === null ? 0 : Math.max(0, this.lastWriteAt + this.minIntervalMs - this.now());
    if (wait === 0) {
      this.attempt(() => this.write('working'));
      return;
    }
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (!this.closed) this.attempt(() => this.write('working'));
    }, wait);
  }

  private snapshot(phase: PreviewState['phase']): Omit<PreviewState, 'seq'> {
    return {
      turnId: this.options.turnId,
      phase,
      destination: this.options.destination,
      text: this.filter(this.raw),
      tools: this.tools,
    };
  }

  private write(phase: PreviewState['phase']): void {
    const body = this.snapshot(phase);
    const key = JSON.stringify(body);
    if (phase === 'working' && key === this.lastWritten) return;
    const state: PreviewState = { ...body, seq: this.seq + 1 };
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, this.file);
      this.seq = state.seq;
      this.lastWritten = key;
      this.lastWriteAt = this.now();
    } catch (error) {
      this.fail(error);
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
    }
  }

  private remove(): void {
    try {
      fs.rmSync(this.file, { force: true });
    } catch (error) {
      this.fail(error);
    }
  }

  private fail(error: unknown): void {
    try {
      this.options.onError?.(error instanceof Error ? error.message : String(error));
    } catch {}
  }
}

export function startTurnPreview(turn: {
  batch: readonly MessageInRow[];
  routing: RoutingContext;
  turnId: string | null;
  dir: string;
  log: (message: string) => void;
}): PreviewStateWriter | null {
  try {
    return createTurnPreview(turn);
  } catch (error) {
    turn.log(`Preview state not started: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function createTurnPreview(turn: Parameters<typeof startTurnPreview>[0]): PreviewStateWriter | null {
  const destination = previewDestinationForTurn(turn.batch, turn.routing);
  const turnId = turn.turnId ?? turn.routing.inReplyTo;
  if (!destination || !turnId) return null;
  return new PreviewStateWriter({
    dir: turn.dir,
    turnId,
    destination,
    startSeq: getMaxOutboundSeq(),
    outbound: { maxSeq: getMaxOutboundSeq, hasVisibleSince: (seq) => getVisibleChatOutboundSince(seq).length > 0 },
    onError: (message) => turn.log(`Preview state not written: ${message}`),
  });
}

export function previewToolObservers(
  preview: PreviewStateWriter,
): Array<NeutralEventObserver & { owner: string; type: NeutralAgentEventType }> {
  return [
    {
      owner: 'preview',
      name: 'preview-tool-start',
      type: 'tool_execution_start',
      handle: (event) => {
        if (event.type === 'tool_execution_start') preview.toolStarted(event.toolCallId, event.toolName, event.input);
      },
    },
    {
      owner: 'preview',
      name: 'preview-tool-end',
      type: 'tool_execution_end',
      handle: (event) => {
        if (event.type === 'tool_execution_end') {
          preview.toolEnded(event.toolCallId, event.toolName, event.status === 'success');
        }
      },
    },
  ];
}

export function removeStalePreviewState(dir: string): void {
  try {
    fs.rmSync(path.join(dir, PREVIEW_STATE_FILE), { force: true });
  } catch {}
}
