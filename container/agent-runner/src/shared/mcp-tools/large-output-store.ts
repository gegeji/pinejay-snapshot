import fs from 'fs';
import path from 'path';

import { loadConfig } from '../../core/config.js';
import { normalizeHarnessPolicy } from '../../core/harness-policy.js';
import { newId } from '@shared/ids.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

export interface ToolOutputBudget {
  singleResultChars: number;
  turnBudgetChars: number;
  previewChars: number;
}

const CHARS_PER_TOKEN = 4;

const DEFAULT_PREVIEW_CHARS = 2000;

export const DEFAULT_TOOL_OUTPUT_BUDGET: ToolOutputBudget = {
  singleResultChars: 8000 * CHARS_PER_TOKEN,
  turnBudgetChars: 24000 * CHARS_PER_TOKEN,
  previewChars: DEFAULT_PREVIEW_CHARS,
};

export function toolOutputBudgetFromContextBudget(contextBudget: {
  softTokens: number;
  hardTokens: number;
}): ToolOutputBudget {
  return {
    singleResultChars: Math.max(1, Math.round(contextBudget.softTokens * CHARS_PER_TOKEN)),
    turnBudgetChars: Math.max(1, Math.round(contextBudget.hardTokens * CHARS_PER_TOKEN)),
    previewChars: DEFAULT_PREVIEW_CHARS,
  };
}

function resolveBudget(): ToolOutputBudget {
  try {
    const policy = normalizeHarnessPolicy(loadConfig().harnessPolicy);
    return toolOutputBudgetFromContextBudget(policy.contextBudget);
  } catch (e) {
    log(`resolveBudget failed, using defaults: ${e instanceof Error ? e.message : String(e)}`);
    return DEFAULT_TOOL_OUTPUT_BUDGET;
  }
}

function storageDir(): string {
  return process.env.NANOCLAW_TOOL_OUTPUT_DIR || '/workspace/agent/.tool-output';
}

const MAX_STORED_FILES = 200;

const PERSISTED_OPEN_TAG = '<persisted-tool-output>';
const PERSISTED_CLOSE_TAG = '</persisted-tool-output>';

function sanitizeToolName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40);
  return cleaned || 'tool';
}

function formatSize(chars: number): string {
  const kb = chars / 1024;
  return kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb.toFixed(1)} KB`;
}

function generatePreview(content: string, maxChars: number): { preview: string; hasMore: boolean } {
  if (content.length <= maxChars) return { preview: content, hasMore: false };
  let truncated = content.slice(0, maxChars);
  const lastNewline = truncated.lastIndexOf('\n');
  if (lastNewline > maxChars / 2) truncated = truncated.slice(0, lastNewline + 1);
  return { preview: truncated, hasMore: true };
}

function pruneOldFiles(dir: string): void {
  try {
    const entries = fs
      .readdirSync(dir)
      .map((name) => {
        const full = path.join(dir, name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = entries.length - MAX_STORED_FILES;
    for (let i = 0; i < excess; i++) fs.rmSync(entries[i].full, { force: true });
  } catch (e) {
    log(`pruneOldFiles failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
  }
}

function writeToDisk(toolName: string, content: string): string | null {
  try {
    const dir = storageDir();
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${newId(sanitizeToolName(toolName))}.txt`);
    fs.writeFileSync(filePath, content, 'utf8');
    pruneOldFiles(dir);
    return filePath;
  } catch (e) {
    log(`writeToDisk failed for tool "${toolName}": ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

function buildPersistedMessage(preview: string, hasMore: boolean, originalChars: number, filePath: string): string {
  const lines = [
    PERSISTED_OPEN_TAG,
    `This tool result was too large (${originalChars.toLocaleString()} characters, ${formatSize(originalChars)}) and was saved to disk instead of being returned inline.`,
    `Full output saved to: ${filePath}`,
    'Read specific sections with your file-reading tool using offset/limit (e.g. the Read tool, or `sed -n` in Bash) rather than re-running the tool call.',
    '',
    `Preview (first ${preview.length.toLocaleString()} chars):`,
    preview,
  ];
  if (hasMore) lines.push('...');
  lines.push(PERSISTED_CLOSE_TAG);
  return lines.join('\n');
}

function buildInlineFallbackMessage(preview: string, hasMore: boolean, originalChars: number): string {
  const parts = [preview];
  if (hasMore) parts.push('...');
  parts.push(
    '',
    `[Tool output truncated: response was ${originalChars.toLocaleString()} characters and could not be saved to disk. Only the preview above is available.]`,
  );
  return parts.join('\n');
}

const TURN_IDLE_RESET_MS = 5 * 60 * 1000;

let turnAccumulatedChars = 0;
let lastActivityAtMs = 0;

export function _resetToolOutputTurnStateForTests(): void {
  turnAccumulatedChars = 0;
  lastActivityAtMs = 0;
}

export interface MaybeSaveLargeToolOutputParams {
  toolName: string;
  content: string;
  budget?: ToolOutputBudget;
  now?: () => number;
}

export function maybeSaveLargeToolOutput(params: MaybeSaveLargeToolOutputParams): string {
  try {
    const budget = params.budget ?? resolveBudget();
    const now = params.now ?? Date.now;
    const nowMs = now();

    if (nowMs - lastActivityAtMs > TURN_IDLE_RESET_MS) turnAccumulatedChars = 0;
    lastActivityAtMs = nowMs;

    const content = params.content;
    const contentChars = content.length;
    const overSingleThreshold = contentChars > budget.singleResultChars;
    const wouldExceedTurnBudget = turnAccumulatedChars + contentChars > budget.turnBudgetChars;
    const worthPersisting = contentChars > budget.previewChars;

    if (!overSingleThreshold && !(wouldExceedTurnBudget && worthPersisting)) {
      turnAccumulatedChars += contentChars;
      return content;
    }

    const { preview, hasMore } = generatePreview(content, budget.previewChars);
    const filePath = writeToDisk(params.toolName, content);
    const result =
      filePath !== null
        ? buildPersistedMessage(preview, hasMore, contentChars, filePath)
        : buildInlineFallbackMessage(preview, hasMore, contentChars);

    if (filePath !== null) {
      log(`persisted large tool result: ${params.toolName} (${contentChars} chars -> ${filePath})`);
    }

    turnAccumulatedChars += result.length;
    return result;
  } catch (e) {
    log(`maybeSaveLargeToolOutput failed, returning content unguarded: ${e instanceof Error ? e.message : String(e)}`);
    return params.content;
  }
}
