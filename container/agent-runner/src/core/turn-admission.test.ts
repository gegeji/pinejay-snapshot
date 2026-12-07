import { describe, expect, it } from 'bun:test';

import {
  followUpAdmission,
  needsDedicatedTurn,
  splitDeferredDedicatedTurn,
  type FollowUpAdmission,
  type FollowUpTurnFlags,
} from './turn-admission.js';
import type { MessageInRow } from './db/messages-in.js';

const PASS: FollowUpAdmission = { action: 'pass' };

function row(id: string, kind: string, content: Record<string, unknown> = { text: 'hi' }): MessageInRow {
  return {
    id,
    seq: 1,
    kind,
    timestamp: '2026-08-06T00:00:00Z',
    status: 'pending',
    process_after: null,
    recurrence: null,
    series_id: null,
    tries: 0,
    trigger: 1,
    platform_id: kind === 'chat' || kind === 'chat-sdk' ? 'telegram:123' : null,
    channel_type: kind === 'chat' || kind === 'chat-sdk' ? 'telegram' : null,
    thread_id: null,
    content: JSON.stringify(content),
    turn_id: null,
    system_prompt_addendum: null,
  };
}

const PIPELINE_KINDS: ReadonlySet<string> = new Set(['pipeline_response']);
const NEITHER: FollowUpTurnFlags = { turnIsDedicated: false, turnIsTaskOwned: false, pipelineKinds: PIPELINE_KINDS };

describe('followUpAdmission', () => {
  describe('pass', () => {
    it('passes on empty pending', () => {
      expect(followUpAdmission([], NEITHER)).toEqual(PASS);
    });

    it('passes when every pending row is system plumbing', () => {
      expect(followUpAdmission([row('s1', 'system')], NEITHER)).toEqual(PASS);
    });

    it('passes when every pending row is a declared pipeline kind', () => {
      expect(followUpAdmission([row('q1', 'pipeline_response')], NEITHER)).toEqual(PASS);
    });

    it('treats a kind as conversation once no extension declares it a pipeline kind', () => {
      expect(followUpAdmission([row('q1', 'pipeline_response')], { ...NEITHER, pipelineKinds: new Set() })).toEqual({
        action: 'defer',
        reason: 'fresh-turn',
      });
    });
  });

  describe('defer: task-arrived', () => {
    it('defers when a task row is pending, regardless of turn flags', () => {
      expect(followUpAdmission([row('t1', 'task')], NEITHER)).toEqual({
        action: 'defer',
        reason: 'task-arrived',
      });
    });

    it('fires even inside a dedicated or task-owned turn — task admission is checked first', () => {
      const flags: FollowUpTurnFlags = { turnIsDedicated: true, turnIsTaskOwned: true, pipelineKinds: PIPELINE_KINDS };
      expect(followUpAdmission([row('t1', 'task')], flags)).toEqual({
        action: 'defer',
        reason: 'task-arrived',
      });
    });
  });

  describe('defer: dedicated-turn', () => {
    it('defers a chat row when the active turn is dedicated', () => {
      const flags: FollowUpTurnFlags = { turnIsDedicated: true, turnIsTaskOwned: false, pipelineKinds: PIPELINE_KINDS };
      expect(followUpAdmission([row('c1', 'chat-sdk')], flags)).toEqual({
        action: 'defer',
        reason: 'dedicated-turn',
      });
    });

    it('does not fire when the turn is not dedicated — falls through to the fresh-turn gate instead', () => {
      expect(followUpAdmission([row('c1', 'chat-sdk')], NEITHER)).toEqual({
        action: 'defer',
        reason: 'fresh-turn',
      });
    });
  });

  describe('defer: task-owned-turn', () => {
    it('defers a chat row when the active turn is task-owned (non-dedicated)', () => {
      const flags: FollowUpTurnFlags = { turnIsDedicated: false, turnIsTaskOwned: true, pipelineKinds: PIPELINE_KINDS };
      expect(followUpAdmission([row('c1', 'chat-sdk')], flags)).toEqual({
        action: 'defer',
        reason: 'task-owned-turn',
      });
    });

    it('checks dedicated-turn before task-owned-turn — dedicated wins when both flags are set', () => {
      const flags: FollowUpTurnFlags = { turnIsDedicated: true, turnIsTaskOwned: true, pipelineKinds: PIPELINE_KINDS };
      expect(followUpAdmission([row('c1', 'chat-sdk')], flags)).toEqual({
        action: 'defer',
        reason: 'dedicated-turn',
      });
    });
  });

  describe('defer: slash-command', () => {
    it('defers a pending /clear row', () => {
      expect(followUpAdmission([row('cmd1', 'chat', { text: '/clear' })], NEITHER)).toEqual({
        action: 'defer',
        reason: 'slash-command',
      });
    });

    it('defers a pending /compact row (admin passthrough command)', () => {
      expect(followUpAdmission([row('cmd1', 'chat', { text: '/compact' })], NEITHER)).toEqual({
        action: 'defer',
        reason: 'slash-command',
      });
    });

    it('is checked before the fresh-turn gate — an ordinary chat row does not shadow it', () => {
      const pending = [row('c1', 'chat-sdk'), row('cmd1', 'chat', { text: '/clear' })];
      expect(followUpAdmission(pending, NEITHER)).toEqual({ action: 'defer', reason: 'slash-command' });
    });
  });

  describe('defer: fresh-turn', () => {
    it('defers an ordinary chat row when no other gate applies', () => {
      expect(followUpAdmission([row('c1', 'chat-sdk')], NEITHER)).toEqual({
        action: 'defer',
        reason: 'fresh-turn',
      });
    });

    it('does not classify system or pipeline_response rows as fresh-turn material', () => {
      expect(followUpAdmission([row('s1', 'system')], NEITHER)).toEqual(PASS);
      expect(followUpAdmission([row('q1', 'pipeline_response')], NEITHER)).toEqual(PASS);
    });

    it('fires when conversational input is mixed in with plumbing rows', () => {
      const pending = [row('s1', 'system'), row('c1', 'chat-sdk')];
      expect(followUpAdmission(pending, NEITHER)).toEqual({ action: 'defer', reason: 'fresh-turn' });
    });
  });

  describe('gate order', () => {
    it('task-arrived > dedicated-turn > task-owned-turn > slash-command > fresh-turn', () => {
      const pending = [row('t1', 'task'), row('cmd1', 'chat', { text: '/clear' }), row('c1', 'chat-sdk')];
      const flags: FollowUpTurnFlags = { turnIsDedicated: true, turnIsTaskOwned: true, pipelineKinds: PIPELINE_KINDS };
      expect(followUpAdmission(pending, flags)).toEqual({ action: 'defer', reason: 'task-arrived' });
    });

    it('with no task row: dedicated-turn wins over task-owned-turn, slash-command, and fresh-turn', () => {
      const pending = [row('cmd1', 'chat', { text: '/clear' }), row('c1', 'chat-sdk')];
      const flags: FollowUpTurnFlags = { turnIsDedicated: true, turnIsTaskOwned: true, pipelineKinds: PIPELINE_KINDS };
      expect(followUpAdmission(pending, flags)).toEqual({ action: 'defer', reason: 'dedicated-turn' });
    });

    it('with neither turn flag set: slash-command wins over fresh-turn', () => {
      const pending = [row('cmd1', 'chat', { text: '/clear' }), row('c1', 'chat-sdk')];
      expect(followUpAdmission(pending, NEITHER)).toEqual({ action: 'defer', reason: 'slash-command' });
    });
  });
});

describe('needsDedicatedTurn / splitDeferredDedicatedTurn (real home, smoke check)', () => {
  it('needsDedicatedTurn flags suppress_result_text tasks only', () => {
    const silent = row('d1', 'task', { prompt: 'digest', suppress_result_text: true });
    const loud = row('l1', 'task', { prompt: 'do it' });
    expect(needsDedicatedTurn(silent)).toBe(true);
    expect(needsDedicatedTurn(loud)).toBe(false);
  });

  it('splitDeferredDedicatedTurn peels a silent task out of a mixed batch', () => {
    const task = row('t1', 'task', { prompt: 'compile', suppress_result_text: true });
    const chat = row('c1', 'chat-sdk');
    const { run, deferred } = splitDeferredDedicatedTurn([task, chat]);
    expect(deferred).toEqual([task]);
    expect(run).toEqual([chat]);
  });
});
