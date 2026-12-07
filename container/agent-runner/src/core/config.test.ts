import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { parseRunnerConfig, readConfigFile } from './config.js';

describe('parseRunnerConfig', () => {
  it('does not invent a Provider when container.json has no Runtime Route projection', () => {
    expect(parseRunnerConfig({}).provider).toBe('');
  });

  it('reads only the tool-less setting as tool access', () => {
    expect(parseRunnerConfig({ toolAccess: 'none' }).toolAccess).toBe('none');
    expect(parseRunnerConfig({ toolAccess: 'mcp-only' }).toolAccess).toBe('mcp-only');
    expect(parseRunnerConfig({ toolAccess: 'all' }).toolAccess).toBeUndefined();
    expect(parseRunnerConfig({}).toolAccess).toBeUndefined();
  });

  it('preserves an explicit empty built-in MCP selection and rejects malformed values', () => {
    expect(parseRunnerConfig({}).mcpTools).toBeUndefined();
    expect(parseRunnerConfig({ mcpTools: [] }).mcpTools).toEqual([]);
    expect(parseRunnerConfig({ mcpTools: ['send_message'] }).mcpTools).toEqual(['send_message']);
    expect(() => parseRunnerConfig({ mcpTools: 'all' })).toThrow('mcpTools must be an array');
    expect(() => parseRunnerConfig({ mcpTools: ['send_message', 'send_message'] })).toThrow(
      'must not contain duplicates',
    );
  });

  it('passes codexTurnTimeoutMs through when configured', () => {
    const config = parseRunnerConfig({
      provider: 'codex',
      codexTurnTimeoutMs: 480_000,
    });

    expect(config.provider).toBe('codex');
    expect(config.codexTurnTimeoutMs).toBe(480_000);
    expect(config.turnInactivityTimeoutMs).toBe(480_000);
  });

  it('prefers generic turnInactivityTimeoutMs over the legacy Codex field', () => {
    const config = parseRunnerConfig({
      turnInactivityTimeoutMs: 360_000,
      codexTurnTimeoutMs: 480_000,
    });

    expect(config.turnInactivityTimeoutMs).toBe(360_000);
    expect(config.codexTurnTimeoutMs).toBe(480_000);
  });

  it('leaves codexTurnTimeoutMs undefined when absent or non-numeric', () => {
    expect(parseRunnerConfig({}).codexTurnTimeoutMs).toBeUndefined();
    expect(parseRunnerConfig({ codexTurnTimeoutMs: '480000' }).codexTurnTimeoutMs).toBeUndefined();
    expect(parseRunnerConfig({ turnInactivityTimeoutMs: '480000' }).turnInactivityTimeoutMs).toBeUndefined();
  });

  it('ignores the retired review write settings a Host may still write', () => {
    const config = parseRunnerConfig({ skillManageEnabled: false, writeApprovalEnabled: true }) as unknown as Record<
      string,
      unknown
    >;
    expect(config.skillManageEnabled).toBeUndefined();
    expect(config.writeApprovalEnabled).toBeUndefined();
  });

  it('passes a well-formed mcpServerToolAllow map through tool-face narrowing', () => {
    const config = parseRunnerConfig({
      mcpServerToolAllow: {
        'nowledge-mem': ['memory_search', 'read_working_memory', 'list_crystals', 'memory_add', 'memory_update'],
      },
    });
    expect(config.mcpServerToolAllow?.['nowledge-mem']).toContain('memory_add');
    expect(config.mcpServerToolAllow?.['nowledge-mem']).not.toContain('memory_delete');
  });

  it('leaves mcpServerToolAllow undefined when absent or malformed', () => {
    expect(parseRunnerConfig({}).mcpServerToolAllow).toBeUndefined();
    expect(parseRunnerConfig({ mcpServerToolAllow: 'nope' }).mcpServerToolAllow).toBeUndefined();
    expect(parseRunnerConfig({ mcpServerToolAllow: ['x'] }).mcpServerToolAllow).toBeUndefined();
  });

  it('keeps a list left empty after dropping non-string entries, so the server gets no tools', () => {
    expect(parseRunnerConfig({ mcpServerToolAllow: { s: [1, 2] } }).mcpServerToolAllow).toEqual({ s: [] });
    expect(parseRunnerConfig({ mcpServerToolAllow: { s: [] } }).mcpServerToolAllow).toEqual({ s: [] });
  });

  it('drops non-string tool entries but keeps the valid ones', () => {
    const config = parseRunnerConfig({
      mcpServerToolAllow: { 'nowledge-mem': ['memory_search', 5, null, 'memory_add'] },
    });
    expect(config.mcpServerToolAllow?.['nowledge-mem']).toEqual(['memory_search', 'memory_add']);
  });

  it('preserves HTTP MCP server config from container.json', () => {
    const oldUrl = process.env.NMEM_API_URL;
    const oldKey = process.env.NMEM_API_KEY;
    process.env.NMEM_API_URL = 'http://192.0.2.11:14242';
    process.env.NMEM_API_KEY = 'nmem_test';
    try {
      const config = parseRunnerConfig({
        mcpServers: {
          'nowledge-mem': {
            type: 'http',
            url: '${NMEM_API_URL}/mcp/',
            headers: {
              Authorization: 'Bearer ${NMEM_API_KEY}',
              'X-NMEM-API-Key': '${NMEM_API_KEY}',
            },
          },
        },
      });

      expect(config.mcpServers['nowledge-mem']).toEqual({
        type: 'http',
        url: 'http://192.0.2.11:14242/mcp/',
        headers: {
          Authorization: 'Bearer nmem_test',
          'X-NMEM-API-Key': 'nmem_test',
        },
      });
    } finally {
      if (oldUrl === undefined) {
        delete process.env.NMEM_API_URL;
      } else {
        process.env.NMEM_API_URL = oldUrl;
      }
      if (oldKey === undefined) {
        delete process.env.NMEM_API_KEY;
      } else {
        process.env.NMEM_API_KEY = oldKey;
      }
    }
  });
});

describe('readConfigFile', () => {
  function tmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-config-'));
    scratchDirs.push(dir);
    return dir;
  }

  const scratchDirs: string[] = [];

  afterEach(() => {
    for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads the spawn snapshot', () => {
    const dir = tmpDir();
    const snapshot = path.join(dir, 'session.json');
    fs.writeFileSync(snapshot, JSON.stringify({ provider: 'claude' }));
    expect(readConfigFile(snapshot).provider).toBe('claude');
  });

  it('yields an empty object for a missing or corrupt snapshot, so the required provider check fails', () => {
    const dir = tmpDir();
    const corrupt = path.join(dir, 'session.json');
    fs.writeFileSync(corrupt, '{ this is not json');
    expect(readConfigFile(corrupt)).toEqual({});
    expect(readConfigFile(path.join(dir, 'absent.json'))).toEqual({});
  });
});
