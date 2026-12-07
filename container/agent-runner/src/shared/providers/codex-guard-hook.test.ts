import { spawnSync } from 'child_process';
import os from 'os';
import path from 'path';

import { describe, expect, it } from 'bun:test';

import {
  codexDenyOutput,
  codexGuardHookCommand,
  codexSensitiveExtras,
  decideCodexPreToolUse,
  selfTestCodexGuardHook,
} from './codex-guard-hook.js';

const call = (tool_name: string, tool_input: unknown, cwd = '/workspace/agent'): string =>
  JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd });

describe('decideCodexPreToolUse', () => {
  it('allows ordinary shell commands, patches and MCP calls', () => {
    expect(decideCodexPreToolUse(call('Bash', { command: 'git status && ls' }))).toEqual({ allow: true });
    expect(
      decideCodexPreToolUse(
        call('apply_patch', { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch\n' }),
      ),
    ).toEqual({ allow: true });
    expect(decideCodexPreToolUse(call('mcp__nowledge-mem__memory_search', { query: 'x' }))).toEqual({ allow: true });
  });

  it('refuses a shell command that reads a credential file', () => {
    const verdict = decideCodexPreToolUse(call('Bash', { command: 'cat /workspace/repo/.env' }));
    expect(verdict.allow).toBe(false);
    if (!verdict.allow) expect(verdict.reason).toContain('Blocked:');
  });

  it('refuses a recursive delete of a protected directory', () => {
    const verdict = decideCodexPreToolUse(call('Bash', { command: 'rm -rf /workspace/agent' }));
    expect(verdict.allow).toBe(false);
  });

  it('refuses a patch that writes a credential file', () => {
    const patch = '*** Begin Patch\n*** Add File: deploy/.env\n+K=1\n*** End Patch\n';
    expect(decideCodexPreToolUse(call('apply_patch', { command: patch })).allow).toBe(false);
  });

  it('refuses access to the Codex login file through the configured Codex home', () => {
    const env = { HOME: '/home/node', CODEX_HOME: '/home/node/.codex' };
    expect(decideCodexPreToolUse(call('Bash', { command: 'cat /home/node/.codex/auth.json' }), env).allow).toBe(false);
    expect(decideCodexPreToolUse(call('Bash', { command: 'cat /home/node/.codex-auth/auth.json' }), env).allow).toBe(
      false,
    );
    expect(decideCodexPreToolUse(call('Bash', { command: 'cat auth.json' }, '/home/node/.codex'), env).allow).toBe(
      false,
    );
  });

  it('uses the shell tool input as sent, relative to the call cwd', () => {
    expect(decideCodexPreToolUse(call('Bash', { command: 'cat .env' }, '/tmp')).allow).toBe(false);
  });

  it.each(['', 'not json', 'null', '"text"', '[]'])('refuses input it cannot interpret: %p', (raw) => {
    expect(decideCodexPreToolUse(raw).allow).toBe(false);
  });

  it('derives the sensitive set from the Codex home in the environment', () => {
    const extras = codexSensitiveExtras({ HOME: '/h', CODEX_HOME: '/data/codex' });
    expect(extras.files).toEqual(
      expect.arrayContaining(['/data/codex/auth.json', '/data/codex/config.toml', '/data/codex/hooks.json']),
    );
    expect(extras.files).toContain('/h/.local/share/agently-cli/config.json');
    expect(extras.variables).toMatchObject({ '~': '/h', HOME: '/h' });
    expect(extras.variables?.CODEX_HOME).toBe('/data/codex');
    expect(codexSensitiveExtras({ HOME: '/h' }).files).toContain('/h/.codex/auth.json');
  });
});

describe('hook process', () => {
  const run = (input: string): { status: number | null; stdout: string } => {
    const r = spawnSync('sh', ['-c', codexGuardHookCommand()], { input, encoding: 'utf8', env: process.env });
    return { status: r.status, stdout: r.stdout };
  };

  it('prints a PreToolUse denial for a blocked call and nothing for an allowed one', () => {
    const denied = run(call('Bash', { command: 'cat .env' }));
    expect(denied.status).toBe(0);
    const out = JSON.parse(denied.stdout) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('Blocked:');

    expect(run(call('Bash', { command: 'echo hi' }))).toEqual({ status: 0, stdout: '' });
  });

  it('denies on unreadable input instead of failing open', () => {
    const r = run('{broken');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('formats the denial the way Codex reads it', () => {
    expect(JSON.parse(codexDenyOutput('why'))).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'why' },
    });
  });
});

describe('selfTestCodexGuardHook', () => {
  it('passes for the real hook command', () => {
    expect(() => selfTestCodexGuardHook(codexGuardHookCommand())).not.toThrow();
  });

  it('fails when the command allows everything, exits non-zero or does not exist', () => {
    expect(() => selfTestCodexGuardHook('true')).toThrow(/self-test failed/);
    expect(() => selfTestCodexGuardHook('exit 3')).toThrow(/self-test failed/);
    expect(() => selfTestCodexGuardHook(path.join(os.tmpdir(), 'no-such-runtime-binary'))).toThrow(/self-test failed/);
  });
});
