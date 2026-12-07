import { describe, expect, it } from 'vitest';

import { LearningPreconditionError, learningPreconditionEvidence } from './errors.js';

describe('learningPreconditionEvidence', () => {
  it('carries the reason as underlyingReason and passes through scalar observed/required as-is', () => {
    const err = new LearningPreconditionError('learning state event teaching_delivered requires a ready episode', {
      reason: 'learning-episode-phase-conflict',
      throwSite: 'src/extensions/learning/store.ts:assertLearningStatePreconditions',
      observed: 'feedback_due',
      required: 'ready',
      operationType: 'teaching_delivered',
      courseKey: 'course-econ',
      operationId: 'out-1',
    });

    expect(learningPreconditionEvidence(err)).toEqual({
      underlyingReason: 'learning-episode-phase-conflict',
      preconditionObserved: 'feedback_due',
      preconditionRequired: 'ready',
      operationType: 'teaching_delivered',
      courseKey: 'course-econ',
      operationId: 'out-1',
    });
  });

  it('stringifies a non-scalar required fact instead of dropping or crashing on it', () => {
    const err = new LearningPreconditionError('return_to_main anchor is no longer a declared main-path entry: intro', {
      reason: 'learning-return-anchor-retired',
      throwSite: 'src/extensions/learning/store.ts:assertLearningStatePreconditions',
      observed: 'intro',
      required: ['foundations', 'advanced'],
    });

    const evidence = learningPreconditionEvidence(err);
    expect(evidence.preconditionObserved).toBe('intro');
    expect(evidence.preconditionRequired).toBe('["foundations","advanced"]');
  });

  it('omits fields the throw site never supplied, rather than writing them as undefined placeholders', () => {
    const err = new LearningPreconditionError('learning state goal ids must reference declared course outcomes', {
      reason: 'learning-goal-undeclared',
      throwSite: 'src/extensions/learning/store.ts:validateLearningStateReferences',
    });

    expect(learningPreconditionEvidence(err)).toEqual({ underlyingReason: 'learning-goal-undeclared' });
  });
});
