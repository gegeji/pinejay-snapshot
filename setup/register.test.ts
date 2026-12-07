import { describe, it, expect } from 'vitest';

import { parseArgs } from './register.js';

describe('parseArgs', () => {
  it('returns documented defaults when no flags are given', () => {
    const result = parseArgs([]);
    expect(result).toEqual({
      platformId: '',
      name: '',
      trigger: '',
      folder: '',
      channel: 'discord',
      requiresTrigger: false,
      assistantName: 'Andy',
      sessionMode: 'shared',
    });
  });

  it('parses every flag', () => {
    const result = parseArgs([
      '--platform-id',
      '123456',
      '--name',
      'My Group',
      '--trigger',
      '@Andy',
      '--folder',
      'my-group',
      '--channel',
      'Slack',
      '--assistant-name',
      'Homie',
      '--session-mode',
      'per-thread',
    ]);
    expect(result).toEqual({
      platformId: '123456',
      name: 'My Group',
      trigger: '@Andy',
      folder: 'my-group',
      channel: 'slack',
      requiresTrigger: false,
      assistantName: 'Homie',
      sessionMode: 'per-thread',
    });
  });

  it('lowercases --channel', () => {
    expect(parseArgs(['--channel', 'DISCORD']).channel).toBe('discord');
  });

  it('treats a flag with a missing value as empty rather than swallowing the next flag', () => {
    const result = parseArgs(['--platform-id']);
    expect(result.platformId).toBe('');
  });

  it('leaves requiresTrigger false whether or not --no-trigger-required is passed', () => {
    expect(parseArgs([]).requiresTrigger).toBe(false);
    expect(parseArgs(['--no-trigger-required']).requiresTrigger).toBe(false);
  });

  it('falls back to defaults for --assistant-name and --session-mode with no value', () => {
    expect(parseArgs(['--assistant-name']).assistantName).toBe('Andy');
    expect(parseArgs(['--session-mode']).sessionMode).toBe('shared');
  });
});
