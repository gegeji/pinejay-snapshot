import { describe, expect, it } from 'vitest';

import { HELP_ESCAPE_SENTINEL, buildSystemPrompt, isHelpEscape, validateWithHelpEscape } from './claude-handoff.js';

describe('validateWithHelpEscape', () => {
  it('short-circuits to accept "?" without running the inner validator', () => {
    const inner = (v: string | undefined) => (v === '?' ? 'should not fire' : undefined);
    const wrapped = validateWithHelpEscape(inner);
    expect(wrapped('?')).toBeUndefined();
  });

  it('trims surrounding whitespace before checking for "?"', () => {
    const wrapped = validateWithHelpEscape(() => 'inner ran');
    expect(wrapped('  ?  ')).toBeUndefined();
  });

  it('delegates to the inner validator for any other input', () => {
    const wrapped = validateWithHelpEscape((v) => (v === 'valid' ? undefined : 'invalid input'));
    expect(wrapped('valid')).toBeUndefined();
    expect(wrapped('nope')).toBe('invalid input');
  });

  it('accepts undefined input when there is no inner validator', () => {
    const wrapped = validateWithHelpEscape();
    expect(wrapped(undefined)).toBeUndefined();
  });
});

describe('isHelpEscape / HELP_ESCAPE_SENTINEL', () => {
  it('recognizes a bare "?" as a help escape', () => {
    expect(isHelpEscape('?')).toBe(true);
    expect(isHelpEscape(' ? ')).toBe(true);
  });

  it('rejects non-"?" strings and non-string values', () => {
    expect(isHelpEscape('help')).toBe(false);
    expect(isHelpEscape(undefined)).toBe(false);
    expect(isHelpEscape(42)).toBe(false);
  });

  it('does not treat the sentinel string itself as a help escape', () => {
    expect(isHelpEscape(HELP_ESCAPE_SENTINEL)).toBe(false);
  });
});

describe('buildSystemPrompt', () => {
  it('includes the channel, step, and description', () => {
    const prompt = buildSystemPrompt({
      channel: 'teams',
      step: 'manifest',
      stepDescription: 'building the Teams app package',
    });
    expect(prompt).toContain('wire the teams channel');
    expect(prompt).toContain('"manifest" (building the Teams app package)');
  });

  it('lists completed steps as a checklist when provided', () => {
    const prompt = buildSystemPrompt({
      channel: 'teams',
      step: 'manifest',
      stepDescription: 'x',
      completedSteps: ['created app registration', 'set bot endpoint'],
    });
    expect(prompt).toContain('✓ created app registration');
    expect(prompt).toContain('✓ set bot endpoint');
  });

  it('omits the completed-steps section when none are given', () => {
    const prompt = buildSystemPrompt({ channel: 'teams', step: 'x', stepDescription: 'y' });
    expect(prompt).not.toContain('already completed');
  });

  it("lists collected values verbatim (redaction is the caller's responsibility)", () => {
    const prompt = buildSystemPrompt({
      channel: 'teams',
      step: 'x',
      stepDescription: 'y',
      collectedValues: { appId: 'abcd-1234', secret: '****wxyz' },
    });
    expect(prompt).toContain('appId: abcd-1234');
    expect(prompt).toContain('secret: ****wxyz');
  });

  it('always includes the channel-specific skill and channel driver as relevant files, deduplicated', () => {
    const prompt = buildSystemPrompt({
      channel: 'teams',
      step: 'x',
      stepDescription: 'y',
      files: ['setup/channels/teams.ts'],
    });
    const occurrences = prompt.split('setup/channels/teams.ts').length - 1;
    expect(occurrences).toBe(1);
    expect(prompt).toContain('.claude/skills/add-teams/SKILL.md');
    expect(prompt).toContain('logs/setup.log');
  });
});
