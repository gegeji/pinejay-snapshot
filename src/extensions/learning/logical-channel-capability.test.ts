import { describe, expect, it } from 'vitest';

import { builtInHostExtensions } from '../index.js';

describe('who may reach the logical-channel entry', () => {
  it('is declared by the learning extension and by no other', () => {
    const declaring = builtInHostExtensions
      .filter((extension) => extension.capabilities?.includes('logicalChannels'))
      .map((extension) => extension.id);
    expect(declaring).toEqual(['learning']);
  });
});
