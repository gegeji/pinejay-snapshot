import fs, { mkdtempSync, rmSync } from 'fs';
import path from 'path';
import { tmpdir } from 'os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Session } from '../../shared/types.js';
import { handleHermesFeedbackAction, handleHermesFeedbackDeliveryAction } from './feedback-action.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { hermesHost } from './host-context.js';

hermesHost.set({ install: hostInstall, settings: hostExtensionSettings });

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'hermes-feedback-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const soulSession: Session = {
  id: 'sess-soul',
  agent_group_id: 'soul_agent',
  messaging_group_id: 'mg-1',
  thread_id: null,
  logical_channel_id: null,
  status: 'active',
  container_status: 'running',
  last_active: null,
  created_at: '2026-05-09T00:00:00.000Z',
};

describe('handleHermesFeedbackAction', () => {
  it.each(['positive', 'negative', 'elaborate', 'free_text'])('records valid soul_agent %s feedback', (kind) => {
    const result = handleHermesFeedbackAction(
      {
        kind,
        observation_id: 'obs-1',
        text: 'accurate',
      },
      { hermesGroupDir: root, sourceAgentGroupId: 'soul_agent', now: new Date('2026-05-09T12:00:00.000Z') },
    );

    expect(result.recorded).toBe(true);
    const lines = fs.readFileSync(path.join(root, 'feedback-log.md'), 'utf8').trim().split('\n');
    expect(JSON.parse(lines.at(-1) ?? '')).toMatchObject({
      ts: '2026-05-09T12:00:00.000Z',
      kind,
      source_agent_group_id: 'soul_agent',
      observation_id: 'obs-1',
      text: 'accurate',
    });
  });

  it('records feedback through the delivery action wrapper using trusted session identity', async () => {
    await handleHermesFeedbackDeliveryAction(
      {
        action: 'record_hermes_feedback',
        kind: 'negative',
        observation_id: 'obs-2',
        text: 'not accurate',
        source_agent_group_id: 'fake-agent',
        hermes_group_dir: root,
      },
      soulSession,
      { messageId: 'out-1' },
    );

    const line = fs.readFileSync(path.join(root, 'feedback-log.md'), 'utf8').trim();
    expect(JSON.parse(line)).toMatchObject({
      operation_id: 'out-1',
      kind: 'negative',
      observation_id: 'obs-2',
      source_agent_group_id: 'soul_agent',
    });
  });

  it('deduplicates delivery action replays by trusted message id', async () => {
    const content = {
      action: 'record_hermes_feedback',
      kind: 'positive',
      observation_id: 'obs-2',
      text: 'accurate',
      hermes_group_dir: root,
    };

    await handleHermesFeedbackDeliveryAction(content, soulSession, {
      messageId: 'out-replay',
    });
    await handleHermesFeedbackDeliveryAction(content, soulSession, {
      messageId: 'out-replay',
    });
    await handleHermesFeedbackDeliveryAction(content, soulSession, {
      messageId: 'out-distinct',
    });

    const lines = fs.readFileSync(path.join(root, 'feedback-log.md'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines.map((line) => JSON.parse(line).operation_id)).toEqual(['out-replay', 'out-distinct']);
  });

  it('rejects feedback from non-soul agents', () => {
    expect(() =>
      handleHermesFeedbackAction(
        { kind: 'positive', observation_id: 'obs-1', text: 'accurate' },
        { hermesGroupDir: root, sourceAgentGroupId: 'qa_agent', now: new Date('2026-05-09T12:00:00.000Z') },
      ),
    ).toThrow('only accepted from soul_agent');
  });

  it('rejects invalid feedback kinds', () => {
    expect(() =>
      handleHermesFeedbackAction(
        { kind: 'maybe', observation_id: 'obs-1', text: 'hmm' },
        { hermesGroupDir: root, sourceAgentGroupId: 'soul_agent', now: new Date('2026-05-09T12:00:00.000Z') },
      ),
    ).toThrow('invalid Hermes feedback kind');
  });
});
