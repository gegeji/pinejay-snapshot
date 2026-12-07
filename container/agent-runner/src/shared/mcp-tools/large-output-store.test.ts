import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  _resetToolOutputTurnStateForTests,
  DEFAULT_TOOL_OUTPUT_BUDGET,
  maybeSaveLargeToolOutput,
  toolOutputBudgetFromContextBudget,
  type ToolOutputBudget,
} from './large-output-store.js';

const SMALL_BUDGET: ToolOutputBudget = { singleResultChars: 100, turnBudgetChars: 250, previewChars: 20 };

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-tool-output-'));
  process.env.NANOCLAW_TOOL_OUTPUT_DIR = tmpDir;
  _resetToolOutputTurnStateForTests();
});

afterEach(() => {
  delete process.env.NANOCLAW_TOOL_OUTPUT_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  _resetToolOutputTurnStateForTests();
});

describe('toolOutputBudgetFromContextBudget', () => {
  it('converts tokens to a 4x char budget with the fixed preview size', () => {
    const budget = toolOutputBudgetFromContextBudget({ softTokens: 100, hardTokens: 300 });
    expect(budget.singleResultChars).toBe(400);
    expect(budget.turnBudgetChars).toBe(1200);
    expect(budget.previewChars).toBe(DEFAULT_TOOL_OUTPUT_BUDGET.previewChars);
  });

  it('floors at 1 char so a zero/negative override never disables the guard entirely', () => {
    const budget = toolOutputBudgetFromContextBudget({ softTokens: 0, hardTokens: -5 });
    expect(budget.singleResultChars).toBe(1);
    expect(budget.turnBudgetChars).toBe(1);
  });
});

describe('maybeSaveLargeToolOutput', () => {
  it('passes small content through unchanged', () => {
    const out = maybeSaveLargeToolOutput({ toolName: 'search_site', content: 'short body', budget: SMALL_BUDGET });
    expect(out).toBe('short body');
  });

  it('persists a single result over the per-result threshold and returns a preview + file path', () => {
    const content = 'x'.repeat(500);
    const out = maybeSaveLargeToolOutput({ toolName: 'extract_browser_content', content, budget: SMALL_BUDGET });

    expect(out).toContain('<persisted-tool-output>');
    expect(out).toContain('500 characters');
    expect(out).toMatch(/Full output saved to: (.+extract_browser_content.*\.txt)/);

    const match = out.match(/Full output saved to: (.+\.txt)/);
    expect(match).not.toBeNull();
    const savedPath = match![1];
    expect(fs.existsSync(savedPath)).toBe(true);
    expect(fs.readFileSync(savedPath, 'utf8')).toBe(content);
  });

  it('does not persist content at or under the per-result threshold on its own', () => {
    const content = 'y'.repeat(100);
    const out = maybeSaveLargeToolOutput({ toolName: 'read_site', content, budget: SMALL_BUDGET });
    expect(out).toBe(content);
  });

  it('spills a medium result once the per-turn aggregate budget is exceeded', () => {
    const a = maybeSaveLargeToolOutput({ toolName: 'search_site', content: 'a'.repeat(90), budget: SMALL_BUDGET });
    const b = maybeSaveLargeToolOutput({ toolName: 'search_site', content: 'b'.repeat(90), budget: SMALL_BUDGET });
    const c = maybeSaveLargeToolOutput({ toolName: 'search_site', content: 'c'.repeat(90), budget: SMALL_BUDGET });

    expect(a).toBe('a'.repeat(90));
    expect(b).toBe('b'.repeat(90));
    expect(c).toContain('<persisted-tool-output>');
  });

  it('never persists content at or under previewChars even once the turn budget is blown', () => {
    maybeSaveLargeToolOutput({ toolName: 'search_site', content: 'x'.repeat(500), budget: SMALL_BUDGET });
    const tiny = maybeSaveLargeToolOutput({ toolName: 'search_site', content: 'ok', budget: SMALL_BUDGET });
    expect(tiny).toBe('ok');
  });

  it('resets the aggregate after an idle gap (heuristic turn boundary)', () => {
    let clock = 1_000_000;
    const now = () => clock;

    maybeSaveLargeToolOutput({ toolName: 'search_site', content: 'a'.repeat(90), budget: SMALL_BUDGET, now });
    maybeSaveLargeToolOutput({ toolName: 'search_site', content: 'b'.repeat(90), budget: SMALL_BUDGET, now });

    clock += 6 * 60 * 1000;
    const afterGap = maybeSaveLargeToolOutput({
      toolName: 'search_site',
      content: 'c'.repeat(90),
      budget: SMALL_BUDGET,
      now,
    });

    expect(afterGap).toBe('c'.repeat(90));
  });

  it('falls back to an inline truncation marker when disk write fails', () => {
    const blocker = path.join(tmpDir, 'blocked-file');
    fs.writeFileSync(blocker, 'x');
    process.env.NANOCLAW_TOOL_OUTPUT_DIR = path.join(blocker, 'nested');

    const content = 'z'.repeat(500);
    const out = maybeSaveLargeToolOutput({ toolName: 'read_browser_state', content, budget: SMALL_BUDGET });

    expect(out).toContain('[Tool output truncated:');
    expect(out).toContain('could not be saved to disk');
    expect(out).not.toContain('<persisted-tool-output>');
  });

  it('never throws even if content is not a normal string-like value edge case', () => {
    const out = maybeSaveLargeToolOutput({ toolName: 'search_site', content: '', budget: SMALL_BUDGET });
    expect(out).toBe('');
  });
});
