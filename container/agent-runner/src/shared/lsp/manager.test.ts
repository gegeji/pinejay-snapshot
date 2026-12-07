import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, it, expect } from 'bun:test';

import { DiagnosticsManager, diffDiagnostics, formatDiagnosticsReport } from './manager.js';
import type { LspDiagnostic } from './protocol.js';

function diag(over: Partial<LspDiagnostic> & { message: string }): LspDiagnostic {
  return {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 1,
    ...over,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('diffDiagnostics', () => {
  it('returns empty when current matches baseline exactly', () => {
    const a = [diag({ message: 'boom' })];
    expect(diffDiagnostics(a, a)).toEqual([]);
  });

  it('returns only diagnostics not present in baseline', () => {
    const baseline = [diag({ message: 'old error' })];
    const current = [
      diag({ message: 'old error' }),
      diag({ message: 'new error', range: { start: { line: 5, character: 0 }, end: { line: 5, character: 1 } } }),
    ];
    const delta = diffDiagnostics(baseline, current);
    expect(delta).toHaveLength(1);
    expect(delta[0].message).toBe('new error');
  });

  it('does not report a diagnostic that disappeared (only additions matter)', () => {
    const baseline = [diag({ message: 'will be fixed' })];
    const current: LspDiagnostic[] = [];
    expect(diffDiagnostics(baseline, current)).toEqual([]);
  });
});

describe('formatDiagnosticsReport', () => {
  it('returns null for an empty diagnostics list', () => {
    expect(formatDiagnosticsReport('foo.ts', 'typescript', [])).toBeNull();
  });

  it('filters out info/hint severities and returns null if nothing else remains', () => {
    const onlyHints = [diag({ message: 'style nit', severity: 4 }), diag({ message: 'fyi', severity: 3 })];
    expect(formatDiagnosticsReport('foo.ts', 'typescript', onlyHints)).toBeNull();
  });

  it('formats errors and warnings with file:line:col and severity label', () => {
    const diagnostics = [
      diag({
        message: "Type 'string' is not assignable to type 'number'.",
        severity: 1,
        code: 2322,
        range: { start: { line: 4, character: 2 }, end: { line: 4, character: 3 } },
      }),
      diag({
        message: 'unused variable',
        severity: 2,
        range: { start: { line: 9, character: 0 }, end: { line: 9, character: 1 } },
      }),
    ];
    const report = formatDiagnosticsReport('src/foo.ts', 'typescript', diagnostics);
    expect(report).not.toBeNull();
    expect(report).toContain('New TypeScript diagnostics introduced by this edit:');
    expect(report).toContain('src/foo.ts:5:3 error [2322]');
    expect(report).toContain('src/foo.ts:10:1 warning unused variable');
  });

  it('labels python reports distinctly from typescript', () => {
    const report = formatDiagnosticsReport('foo.py', 'python', [diag({ message: 'bad return type' })]);
    expect(report).toContain('New Python diagnostics introduced by this edit:');
  });

  it('truncates beyond the shown cap with a "+N more" suffix', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      diag({ message: `error ${i}`, range: { start: { line: i, character: 0 }, end: { line: i, character: 1 } } }),
    );
    const report = formatDiagnosticsReport('foo.ts', 'typescript', many);
    expect(report).toContain('+4 more');
  });

  it('truncates an overly long message with an ellipsis', () => {
    const longMessage = 'x'.repeat(500);
    const report = formatDiagnosticsReport('foo.ts', 'typescript', [diag({ message: longMessage })]);
    expect(report).not.toBeNull();
    expect(report!.length).toBeLessThan(400);
    expect(report).toContain('…');
  });
});

describe('DiagnosticsManager (real TypeScript 7 native LSP, end-to-end delta lifecycle)', () => {
  it('reports only diagnostics newly introduced by each edit, not pre-existing ones', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-manager-test-'));
    const relPath = 'app.ts';
    const filePath = path.join(cwd, relPath);
    const manager = new DiagnosticsManager();

    try {
      fs.writeFileSync(filePath, 'const x: number = "hello";\n');
      const report1 = await manager.reportAfterEdit('tool-1', relPath, cwd);
      expect(report1).not.toBeNull();
      expect(report1).toContain('not assignable');

      manager.notePreEdit('tool-2', relPath, cwd);
      await sleep(150);
      fs.writeFileSync(filePath, 'const x: number = 1;\n');
      const report2 = await manager.reportAfterEdit('tool-2', relPath, cwd);
      expect(report2).toBeNull();

      manager.notePreEdit('tool-3', relPath, cwd);
      await sleep(150);
      fs.writeFileSync(filePath, 'const x: number = 1;\nconst y: string = 42;\n');
      const report3 = await manager.reportAfterEdit('tool-3', relPath, cwd);
      expect(report3).not.toBeNull();
      expect(report3).toContain('not assignable');
      const diagnosticLines = report3!.split('\n').filter((l) => l.includes(`${relPath}:`));
      expect(diagnosticLines).toHaveLength(1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }, 20_000);

  it('is a no-op for unsupported extensions and never throws', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-manager-noop-'));
    const manager = new DiagnosticsManager();
    try {
      fs.writeFileSync(path.join(cwd, 'notes.md'), '# hello\n');
      manager.notePreEdit('tool-x', 'notes.md', cwd);
      const report = await manager.reportAfterEdit('tool-x', 'notes.md', cwd);
      expect(report).toBeNull();
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('respects NANOCLAW_LSP_DIAGNOSTICS_ENABLED=0 as a full kill switch', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-manager-disabled-'));
    const prev = process.env.NANOCLAW_LSP_DIAGNOSTICS_ENABLED;
    process.env.NANOCLAW_LSP_DIAGNOSTICS_ENABLED = '0';
    try {
      const manager = new DiagnosticsManager();
      fs.writeFileSync(path.join(cwd, 'bad.ts'), 'const x: number = "hello";\n');
      manager.notePreEdit('tool-y', 'bad.ts', cwd);
      const report = await manager.reportAfterEdit('tool-y', 'bad.ts', cwd);
      expect(report).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.NANOCLAW_LSP_DIAGNOSTICS_ENABLED;
      else process.env.NANOCLAW_LSP_DIAGNOSTICS_ENABLED = prev;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('DiagnosticsManager — degraded diagnose round-trips', () => {
  async function withBudget<T>(ms: number, fn: () => Promise<T>): Promise<T> {
    const prev = process.env.NANOCLAW_LSP_DIAGNOSTICS_TIMEOUT_MS;
    process.env.NANOCLAW_LSP_DIAGNOSTICS_TIMEOUT_MS = String(ms);
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete process.env.NANOCLAW_LSP_DIAGNOSTICS_TIMEOUT_MS;
      else process.env.NANOCLAW_LSP_DIAGNOSTICS_TIMEOUT_MS = prev;
    }
  }

  async function warmClient(manager: DiagnosticsManager, cwd: string): Promise<void> {
    fs.writeFileSync(path.join(cwd, 'warm.ts'), 'export const warm = 1;\n');
    await manager.reportAfterEdit('warm', 'warm.ts', cwd);
  }

  it('stays silent when the pre-edit baseline never arrived', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-baseline-unknown-'));
    const manager = new DiagnosticsManager();
    try {
      await warmClient(manager, cwd);

      const relPath = 'legacy.ts';
      const filePath = path.join(cwd, relPath);
      fs.writeFileSync(filePath, 'const bad: number = "hello";\n');

      await withBudget(1, async () => {
        manager.notePreEdit('edit-1', relPath, cwd);
        await sleep(100);
      });

      fs.writeFileSync(filePath, 'const bad: number = "hello";\nexport const added = 1;\n');
      const report = await manager.reportAfterEdit('edit-1', relPath, cwd);

      expect(report).toBeNull();
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
