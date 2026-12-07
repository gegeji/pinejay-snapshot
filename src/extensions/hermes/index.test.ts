import { describe, expect, it, vi } from 'vitest';

import { createHermesDeliveryActionContribution } from './delivery-actions.js';

describe('Hermes delivery action contribution', () => {
  it('declares the Hermes actions, with the review handler supplied by the extension', () => {
    const publish = vi.fn(async () => {});
    const contribution = createHermesDeliveryActionContribution(publish);
    expect(contribution.componentId).toBe('module:hermes');
    expect(contribution.actions.map(({ action }) => action)).toEqual([
      'record_hermes_feedback',
      'promote_auto_rule_to_manual',
      'hermes_review_publish',
    ]);
    expect(contribution.actions.at(-1)?.handler).toBe(publish);
    for (const definition of contribution.actions) {
      expect(definition.handler).toEqual(expect.any(Function));
    }
  });
});
