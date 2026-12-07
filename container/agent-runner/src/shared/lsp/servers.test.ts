import fs from 'fs';

import { describe, it, expect } from 'bun:test';

import { languageForFile, languageIdForFile, resolveServerCommand } from './servers.js';

describe('languageForFile', () => {
  it('maps .ts and .tsx to typescript', () => {
    expect(languageForFile('foo.ts')).toBe('typescript');
    expect(languageForFile('foo.tsx')).toBe('typescript');
    expect(languageForFile('/abs/path/Component.TSX')).toBe('typescript'); // case-insensitive
  });

  it('maps .py to python', () => {
    expect(languageForFile('foo.py')).toBe('python');
  });

  it('returns null for out-of-scope extensions (P1 is TS + Python only)', () => {
    expect(languageForFile('foo.js')).toBeNull();
    expect(languageForFile('foo.jsx')).toBeNull();
    expect(languageForFile('foo.md')).toBeNull();
    expect(languageForFile('foo.go')).toBeNull();
    expect(languageForFile('noextension')).toBeNull();
  });
});

describe('languageIdForFile', () => {
  it('distinguishes .tsx from .ts', () => {
    expect(languageIdForFile('foo.ts')).toBe('typescript');
    expect(languageIdForFile('foo.tsx')).toBe('typescriptreact');
  });

  it('reports python for .py', () => {
    expect(languageIdForFile('foo.py')).toBe('python');
  });
});

describe('resolveServerCommand', () => {
  it('resolves TypeScript 7 native LSP to an existing executable file', () => {
    const resolved = resolveServerCommand('typescript', import.meta.dir);
    expect(resolved).not.toBeNull();
    expect(resolved!.args).toEqual(['--lsp', '--stdio']);
    expect(resolved!.diagnosticsTransport).toBe('pull');
    expect(fs.existsSync(resolved!.command)).toBe(true);
    expect(resolved!.command).toContain('typescript');
  });

  it('resolves pyright-langserver to an existing executable file', () => {
    const resolved = resolveServerCommand('python', import.meta.dir);
    expect(resolved).not.toBeNull();
    expect(resolved!.args).toEqual(['--stdio']);
    expect(resolved!.diagnosticsTransport).toBe('push');
    expect(fs.existsSync(resolved!.command)).toBe(true);
    expect(resolved!.command).toContain('pyright');
  });

  it('returns null (not throws) when the package cannot be found from startDir', () => {
    expect(resolveServerCommand('typescript', '/no-such-directory-xyz')).toBeNull();
  });
});
