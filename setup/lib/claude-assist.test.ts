import { describe, expect, it } from 'vitest';

import {
  buildPrompt,
  formatToolUse,
  handleStreamEvent,
  parseResponse,
  shortenPath,
  type StreamEvent,
} from './claude-assist.js';

describe('parseResponse', () => {
  it('extracts REASON and COMMAND from a well-formed reply', () => {
    const raw = 'REASON: docker is not running\nCOMMAND: open -a Docker\n';
    expect(parseResponse(raw)).toEqual({
      reason: 'docker is not running',
      command: 'open -a Docker',
    });
  });

  it('tolerates leading/trailing explanation text around the two fields', () => {
    const raw = [
      'Sure, here is my diagnosis.',
      '',
      'REASON: the port is already bound',
      'COMMAND: lsof -ti:3000 | xargs kill',
      '',
      'Let me know if that helps!',
    ].join('\n');
    expect(parseResponse(raw)).toEqual({
      reason: 'the port is already bound',
      command: 'lsof -ti:3000 | xargs kill',
    });
  });

  it('returns null when COMMAND is exactly "none" (case-insensitive)', () => {
    expect(parseResponse('REASON: no safe fix\nCOMMAND: none')).toBeNull();
    expect(parseResponse('REASON: no safe fix\nCOMMAND: None')).toBeNull();
  });

  it('returns null when REASON is missing', () => {
    expect(parseResponse('COMMAND: echo hi')).toBeNull();
  });

  it('returns null when COMMAND is missing', () => {
    expect(parseResponse('REASON: because')).toBeNull();
  });

  it('returns null when COMMAND is empty', () => {
    expect(parseResponse('REASON: because\nCOMMAND: ')).toBeNull();
  });
});

describe('formatToolUse', () => {
  it('describes a Read call by its shortened file path', () => {
    const result = formatToolUse('Read', { file_path: `${process.cwd()}/setup/auto.ts` });
    expect(result).toBe('Reading setup/auto.ts');
  });

  it('describes a Bash call, collapsing whitespace and truncating long commands', () => {
    const result = formatToolUse('Bash', {
      command: 'echo   one\n  two   three',
    });
    expect(result).toBe('Running echo one two three');
  });

  it('truncates a very long Bash command with an ellipsis', () => {
    const cmd = 'a'.repeat(100);
    const result = formatToolUse('Bash', { command: cmd });
    expect(result.startsWith('Running ')).toBe(true);
    expect(result.endsWith('…')).toBe(true);
    expect(result.length).toBe('Running '.length + 61);
  });

  it('describes Grep and Glob calls by their pattern', () => {
    expect(formatToolUse('Grep', { pattern: 'TODO' })).toBe('Searching for "TODO"');
    expect(formatToolUse('Glob', { pattern: '**/*.ts' })).toBe('Finding **/*.ts');
  });

  it('falls back to a generic "Using <tool>" for unrecognized tools', () => {
    expect(formatToolUse('WebFetch', { url: 'https://example.com' })).toBe('Using WebFetch');
  });
});

describe('shortenPath', () => {
  it('strips the current working directory prefix', () => {
    const abs = `${process.cwd()}/setup/lib/claude-assist.ts`;
    expect(shortenPath(abs)).toBe('setup/lib/claude-assist.ts');
  });

  it('leaves paths outside the cwd untouched', () => {
    expect(shortenPath('/some/other/place.ts')).toBe('/some/other/place.ts');
  });
});

describe('handleStreamEvent', () => {
  it('forwards text blocks to appendText', () => {
    const appended: string[] = [];
    const actions: string[] = [];
    const event: StreamEvent = {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'REASON: x\n' }] },
    };
    handleStreamEvent(event, {
      setAction: (a) => actions.push(a),
      appendText: (t) => appended.push(t),
    });
    expect(appended).toEqual(['REASON: x\n']);
    expect(actions).toEqual([]);
  });

  it('forwards tool_use blocks to setAction as a formatted breadcrumb', () => {
    const appended: string[] = [];
    const actions: string[] = [];
    const event: StreamEvent = {
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'foo' } }],
      },
    };
    handleStreamEvent(event, {
      setAction: (a) => actions.push(a),
      appendText: (t) => appended.push(t),
    });
    expect(actions).toEqual(['Searching for "foo"']);
    expect(appended).toEqual([]);
  });

  it('ignores non-assistant event types entirely', () => {
    const appended: string[] = [];
    const actions: string[] = [];
    const event: StreamEvent = {
      type: 'result',
      message: { content: [{ type: 'text', text: 'should not appear' }] },
    };
    handleStreamEvent(event, {
      setAction: (a) => actions.push(a),
      appendText: (t) => appended.push(t),
    });
    expect(appended).toEqual([]);
    expect(actions).toEqual([]);
  });

  it('handles an assistant event with no content blocks', () => {
    const appended: string[] = [];
    const actions: string[] = [];
    handleStreamEvent(
      { type: 'assistant' },
      { setAction: (a) => actions.push(a), appendText: (t) => appended.push(t) },
    );
    expect(appended).toEqual([]);
    expect(actions).toEqual([]);
  });
});

describe('buildPrompt', () => {
  it('includes the step name and error message', () => {
    const prompt = buildPrompt({ stepName: 'timezone', msg: 'invalid IANA zone' }, '/repo');
    expect(prompt).toContain('Failed step: timezone');
    expect(prompt).toContain('Error shown to the user: invalid IANA zone');
  });

  it('includes the step-specific file references for a known step', () => {
    const prompt = buildPrompt({ stepName: 'timezone', msg: 'x' }, '/repo');
    expect(prompt).toContain('setup/timezone.ts');
    expect(prompt).toContain('setup/lib/tz-from-claude.ts');
  });

  it('falls back to only the big-picture files for an unknown step', () => {
    const prompt = buildPrompt({ stepName: 'not-a-real-step', msg: 'x' }, '/repo');
    expect(prompt).toContain('README.md');
    expect(prompt).toContain('setup/auto.ts');
  });

  it('deduplicates a step file reference that overlaps a big-picture file', () => {
    const prompt = buildPrompt({ stepName: 'channel', msg: 'x' }, '/repo');
    const occurrences = prompt.split('setup/auto.ts').length - 1;
    expect(occurrences).toBe(1);
  });

  it('includes the hint line only when a hint is provided', () => {
    const withHint = buildPrompt({ stepName: 'x', msg: 'y', hint: 'try restarting' }, '/repo');
    expect(withHint).toContain('Hint shown to the user: try restarting');

    const withoutHint = buildPrompt({ stepName: 'x', msg: 'y' }, '/repo');
    expect(withoutHint).not.toContain('Hint shown to the user');
  });

  it('references the raw log path relative to the project root when given', () => {
    const prompt = buildPrompt({ stepName: 'x', msg: 'y', rawLogPath: '/repo/logs/setup-steps/01-x.log' }, '/repo');
    expect(prompt).toContain('logs/setup-steps/01-x.log');
    expect(prompt).not.toContain('logs/setup-steps/\n');
  });

  it('falls back to the steps directory when no raw log path is given', () => {
    const prompt = buildPrompt({ stepName: 'x', msg: 'y' }, '/repo');
    expect(prompt).toContain('logs/setup-steps/');
  });
});
