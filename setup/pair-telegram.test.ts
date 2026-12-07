import { describe, it, expect } from 'vitest';

import { parseArgs, intentToString } from './pair-telegram.js';

describe('parseArgs', () => {
  it('defaults to the main intent when --intent is absent', () => {
    expect(parseArgs([])).toBe('main');
  });

  it('defaults to main when --intent has no value', () => {
    expect(parseArgs(['--intent'])).toBe('main');
  });

  it('parses an explicit main intent', () => {
    expect(parseArgs(['--intent', 'main'])).toBe('main');
  });

  it('parses a wire-to intent, keeping the folder name intact', () => {
    expect(parseArgs(['--intent', 'wire-to:my-group'])).toEqual({
      kind: 'wire-to',
      folder: 'my-group',
    });
  });

  it('parses a new-agent intent', () => {
    expect(parseArgs(['--intent', 'new-agent:homie'])).toEqual({
      kind: 'new-agent',
      folder: 'homie',
    });
  });

  it('handles a folder name that itself contains a colon', () => {
    expect(parseArgs(['--intent', 'wire-to:foo:bar'])).toEqual({
      kind: 'wire-to',
      folder: 'foo:bar',
    });
  });

  it('throws on an unrecognized intent', () => {
    expect(() => parseArgs(['--intent', 'bogus'])).toThrow('Unknown intent: bogus');
  });

  it('takes the last --intent when passed more than once', () => {
    expect(parseArgs(['--intent', 'main', '--intent', 'wire-to:later'])).toEqual({
      kind: 'wire-to',
      folder: 'later',
    });
  });
});

describe('intentToString', () => {
  it('renders main as the literal string', () => {
    expect(intentToString('main')).toBe('main');
  });

  it('renders wire-to as kind:folder', () => {
    expect(intentToString({ kind: 'wire-to', folder: 'my-group' })).toBe('wire-to:my-group');
  });

  it('renders new-agent as kind:folder', () => {
    expect(intentToString({ kind: 'new-agent', folder: 'homie' })).toBe('new-agent:homie');
  });

  it('round-trips through parseArgs for structured intents', () => {
    const rendered = 'wire-to:round-trip';
    const parsed = parseArgs(['--intent', rendered]);
    expect(intentToString(parsed)).toBe(rendered);
  });
});
