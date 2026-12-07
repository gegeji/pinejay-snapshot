import { afterEach, beforeEach, describe, it, expect } from 'bun:test';

import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { recordHermesFeedback } from './hermes-feedback.js';

function readEmittedSystemActions(): Array<{ id: string; kind: string; content: string }> {
  return getOutboundDb()
    .prepare("SELECT id, kind, content FROM messages_out WHERE kind = 'system' ORDER BY rowid ASC")
    .all() as Array<{ id: string; kind: string; content: string }>;
}

describe('hermes-feedback', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  it('emits a record_hermes_feedback system action with kind + optional fields', async () => {
    const r = await recordHermesFeedback.handler({
      kind: 'elaborate',
      observation_id: 'obs-42',
      text: '部分准确，但漏了周末的上下文',
    });
    expect(r.isError).toBeFalsy();
    const emitted = readEmittedSystemActions();
    expect(emitted).toHaveLength(1);
    const a = JSON.parse(emitted[0]!.content);
    expect(a.action).toBe('record_hermes_feedback');
    expect(a.kind).toBe('elaborate');
    expect(a.observation_id).toBe('obs-42');
    expect(a.text).toBe('部分准确，但漏了周末的上下文');
  });

  it('emits with only kind when observation_id/text are absent (no empty-string fields)', async () => {
    await recordHermesFeedback.handler({ kind: 'positive', observation_id: '', text: '' });
    const a = JSON.parse(readEmittedSystemActions()[0]!.content);
    expect(a.kind).toBe('positive');
    expect('observation_id' in a).toBe(false);
    expect('text' in a).toBe(false);
  });

  it('rejects an unknown kind without emitting (mirrors host VALID_KINDS)', async () => {
    const r = await recordHermesFeedback.handler({ kind: 'ambiguous' });
    expect(r.isError).toBeTruthy();
    expect(readEmittedSystemActions()).toHaveLength(0);
  });

  it('rejects a missing kind without emitting', async () => {
    const r = await recordHermesFeedback.handler({ text: 'no kind' });
    expect(r.isError).toBeTruthy();
    expect(readEmittedSystemActions()).toHaveLength(0);
  });
});
