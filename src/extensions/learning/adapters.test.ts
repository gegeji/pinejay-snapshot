import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { validateLearningDomainAdapter } from './adapter.js';
import { validateRuntimeCoursePromotionPlan } from './course-promotion.js';

const GROUPS = [
  ['qa_generic_topic_1133', 'economics'],
  ['qa_generic_psychology_learn', 'psychology'],
  ['qa_generic_french_learning', 'french'],
] as const;

describe('installed learning domain adapters', () => {
  it.each(GROUPS)('%s validates as the %s adapter', (folder, expectedId) => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'config', 'learning-domains', `${folder}.json`), 'utf8'),
    );
    const adapter = validateLearningDomainAdapter(raw);
    expect(adapter.id).toBe(expectedId);
    expect(adapter.learner_key).toBe('owner');
    expect(adapter.activity_generators.length).toBeGreaterThan(2);
    expect(adapter.evidence_rules.length).toBeGreaterThan(2);
  });

  it('encodes the economics literacy goal, spiral path, and formula-as-support policy', () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'config', 'learning-domains', 'qa_generic_topic_1133.json'), 'utf8'),
    );
    const adapter = validateLearningDomainAdapter(raw);
    expect(adapter.anchor_goal).toContain('economic news');
    expect(adapter.course_design?.outcomes.map((outcome) => outcome.id)).toEqual(
      expect.arrayContaining(['O1-decode', 'O2-causal', 'O6-investment', 'O7-transfer']),
    );
    expect(adapter.course_design?.main_path.map((module) => module.id)).toEqual(
      expect.arrayContaining(['M0-economic-thinking', 'M7-analysis-studio']),
    );
    expect(adapter.course_design?.formula_policy).toContain('not treat memorizing');
    expect(adapter.initial_frontier?.main_path_position).toBe('M1-money-time-risk');
  });

  it('rejects malformed or duplicate course outcome and path ids', () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'config', 'learning-domains', 'qa_generic_topic_1133.json'), 'utf8'),
    );
    raw.course_design.outcomes = [{ id: 'O1' }, { id: 'O1' }];
    expect(() => validateLearningDomainAdapter(raw)).toThrow(/ids must be unique/);
    raw.course_design.outcomes = [null];
    expect(() => validateLearningDomainAdapter(raw)).toThrow(/records with safe ids/);
  });

  it.each(['qa_generic_psychology_learn', 'qa_generic_topic_1133'] as const)(
    '%s uses runtime course planning and accepts a validated synthetic promotion plan',
    (courseKey) => {
      const adapter = validateLearningDomainAdapter(
        JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', 'learning-domains', `${courseKey}.json`), 'utf8')),
      );
      const plan = validateRuntimeCoursePromotionPlan({
        schema_version: 1,
        migration_id: 'synthetic-plan-v1',
        course_key: courseKey,
        adapter_id: adapter.id,
        purpose: 'Synthetic baseline course route',
        outcomes: [{ id: 'O1', description: 'Explain core terms' }],
        main_path: [{ id: 'U0', label: 'Opening unit' }],
        learning_preferences: ['concise examples'],
        revision_summary: 'Initial synthetic plan',
        stage: { id: 'systematic-foundations', title: 'Synthetic foundations' },
        start_frontier: {
          main_path_position: 'U0',
          focus_outcomes: ['O1'],
          active_question: 'How do the basic terms connect?',
          active_concepts: ['term-a'],
          prerequisite_gaps: [],
          open_inquiries: [],
          review_due: [],
          next_move_candidates: ['continue'],
        },
        prior_coverage: {
          classification: 'prior_exposure',
          stage_id: 'prior-intro',
          stage_title: 'Earlier overview',
          summary: 'Synthetic baseline for schema validation.',
          mapped_path_ids: ['U0'],
        },
      });
      expect(adapter.course_plan_mode).toBe('runtime');
      expect(plan.course_key).toBe(courseKey);
      expect(plan.stage.id).toBe('systematic-foundations');
      expect(plan.prior_coverage.classification).toBe('prior_exposure');
    },
  );
});
