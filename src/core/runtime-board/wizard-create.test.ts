import { describe, expect, it } from 'vitest';

import {
  slugifyFolder,
  validateWizardCreateInput,
  wizardCreateAuditSummary,
  type WizardCreateInput,
} from './wizard-create.js';

function ok(raw: unknown): WizardCreateInput {
  const res = validateWizardCreateInput(raw);
  if (!res.ok) throw new Error(`expected ok, got: ${res.error}`);
  return res.value;
}

function err(raw: unknown): string {
  const res = validateWizardCreateInput(raw);
  if (res.ok) throw new Error('expected rejection');
  return res.error;
}

describe('validateWizardCreateInput', () => {
  it('accepts a full valid payload and normalizes it', () => {
    const v = ok({
      name: '  Research Bot ',
      folder: 'research-bot',
      channel: 'codex-oauth',
      effort: 'high',
      instructions: '  do research\n',
    });
    expect(v).toEqual({
      name: 'Research Bot',
      folder: 'research-bot',
      channel: 'codex-oauth',
      outlet: null,
      effort: 'high',
      instructions: 'do research',
    });
  });

  it('rejects a blank / missing name', () => {
    expect(err({ name: '   ' })).toMatch(/name is required/);
    expect(err({})).toMatch(/name is required/);
  });

  it('rejects a folder carrying path characters (traversal class)', () => {
    expect(err({ name: 'x', folder: 'a/b' })).toMatch(/safe path segment/);
    expect(err({ name: 'x', folder: '../escape' })).toMatch(/safe path segment/);
    expect(err({ name: 'x', folder: '.hidden' })).toMatch(/safe path segment/);
    expect(err({ name: 'x', folder: 'Upper' })).toMatch(/safe path segment/);
  });

  it('derives a safe folder from the name when folder is omitted', () => {
    expect(ok({ name: 'My Cool Agent!' }).folder).toBe('my-cool-agent');
    expect(ok({ name: '***' }).folder).toBe('agent');
    expect(slugifyFolder('A B')).toBe('a-b');
  });

  it('accepts only the four runtime channels', () => {
    expect(err({ name: 'x', channel: 'gemini' })).toMatch(/channel must be one of/);
    expect(err({ name: 'x', channel: 'codex' })).toMatch(/channel must be one of/);
    expect(ok({ name: 'x', channel: 'claude-oauth' }).channel).toBe('claude-oauth');
    expect(ok({ name: 'x' }).channel).toBeNull();
  });

  it('requires an outlet on an api-key channel and refuses one elsewhere', () => {
    expect(err({ name: 'x', channel: 'codex-api-key' })).toMatch(/needs an outlet/);
    expect(err({ name: 'x', channel: 'codex-oauth', outlet: 'o1' })).toMatch(/only valid on an api-key channel/);
    expect(ok({ name: 'x', channel: 'claude-api-key', outlet: ' o1 ' }).outlet).toBe('o1');
  });

  it('rejects an effort outside the enum', () => {
    expect(err({ name: 'x', effort: 'turbo' })).toMatch(/effort/);
    expect(ok({ name: 'x', effort: 'xhigh' }).effort).toBe('xhigh');
    expect(ok({ name: 'x', effort: '' }).effort).toBeNull();
  });

  it('normalizes empty instructions to null', () => {
    expect(ok({ name: 'x', instructions: '   ' }).instructions).toBeNull();
  });
});

describe('wizardCreateAuditSummary', () => {
  it('names the agent, folder, and any channel/effort', () => {
    const s = wizardCreateAuditSummary(ok({ name: 'Bot', folder: 'bot', channel: 'codex-oauth', effort: 'high' }));
    expect(s).toContain('Bot');
    expect(s).toContain('folder=bot');
    expect(s).toContain('channel=codex-oauth');
    expect(s).toContain('effort=high');
  });
});
