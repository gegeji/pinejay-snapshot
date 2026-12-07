import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { renderLearningContextBlock } from './context.js';
import type { LearningDomainAdapter } from './types.js';

const adapter: LearningDomainAdapter = {
  schema_version: 1,
  id: 'test',
  adapter_version: '1',
  label: 'Test',
  learner_profile: {},
  anchor_goal: 'understand',
  competence_model: [],
  concept_graph: {},
  knowledge_types: [],
  misconception_library: [],
  activity_generators: [],
  representation_rules: [],
  evidence_rules: [],
  epistemic_rules: [],
  safety_boundaries: [],
};

describe('learning context', () => {
  it('uses valid JSON inside the learning marker', () => {
    const db = new Database(':memory:');
    db.close();
    const block = renderLearningContextBlock({
      adapter,
      frontier: { version: 0, episode_phase: 'awaiting_response', episode_version: 3 },
      recentEvidence: [],
      activeActivity: { id: 'la-1', response_kind: 'text_reply' },
    });
    const json = block.slice('<learning_context>\n'.length, -'\n</learning_context>'.length);
    expect(JSON.parse(json)).toMatchObject({
      runtime: {
        pacing: expect.stringContaining('do not call send_learning_activity'),
        evidence_boundary: expect.stringContaining('Content exposure is not learner evidence'),
        interaction: expect.stringContaining('Episode phases are enforceable'),
      },
      adapter: { id: 'test' },
      frontier: { version: 0, episode_phase: 'awaiting_response', episode_version: 3 },
      active_activity: { id: 'la-1', response_kind: 'text_reply' },
    });
  });

  it('carries the shared writing rule against defensive and preachy copy', () => {
    const block = renderLearningContextBlock({
      adapter,
      frontier: { version: 0, episode_phase: 'ready', episode_version: 1 },
      recentEvidence: [],
    });
    const json = block.slice('<learning_context>\n'.length, -'\n</learning_context>'.length);
    const writing = JSON.parse(json).runtime.writing as string;
    expect(writing).toContain('knows an example is a teaching model');
    expect(writing).toContain('教学假设');
    expect(writing).toContain('State a model premise once, affirmatively');
    expect(writing).toContain('not a footer for every explanation');
    expect(writing).toContain('A footer carries only a conclusion or a data source.');
  });

  it('exposes runtime course planning as a separate gate before the episode protocol', () => {
    const block = renderLearningContextBlock({
      adapter: { ...adapter, course_plan_mode: 'runtime' },
      frontier: { version: 0, episode_phase: 'ready' },
      recentEvidence: [],
      course: {
        course_key: 'course-test',
        learner_key: 'owner',
        status: 'planning',
        version: 0,
        purpose: '',
        outcomes: [],
        main_path: [],
        learning_preferences: [],
        latest_revision_summary: '',
        created_at: '2026-07-28T00:00:00.000Z',
        updated_at: '2026-07-28T00:00:00.000Z',
      },
      courseStages: [
        {
          id: 'stage-1',
          course_key: 'course-test',
          learner_key: 'owner',
          stage_key: 'foundations',
          ordinal: 1,
          title: 'Foundations',
          status: 'active',
          entry_kind: 'initial',
          exit_kind: null,
          predecessor_stage_id: null,
          course_version: 0,
          purpose: 'Build foundations',
          outcomes: [],
          main_path: [],
          learning_preferences: [],
          transition_reason: null,
          started_at: '2026-07-28T00:00:00.000Z',
          ended_at: null,
          created_at: '2026-07-28T00:00:00.000Z',
          updated_at: '2026-07-28T00:00:00.000Z',
        },
      ],
    });
    const json = block.slice('<learning_context>\n'.length, -'\n</learning_context>'.length);
    expect(JSON.parse(json)).toMatchObject({
      runtime: {
        course_lifecycle: expect.stringContaining('Do not teach'),
        plan_changes: expect.stringContaining('update_learning_course(revise)'),
        stage_changes: expect.stringContaining('update_learning_course(transition_stage)'),
        interaction: expect.stringContaining('Only an active course'),
      },
      course: {
        plan_mode: 'runtime',
        status: 'planning',
        version: 0,
        purpose: '',
        active_stage: { stage_key: 'foundations', status: 'active' },
        stage_history: [{ stage_key: 'foundations', status: 'active' }],
      },
    });
  });
});
