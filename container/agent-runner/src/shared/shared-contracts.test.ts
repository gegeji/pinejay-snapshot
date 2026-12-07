import { describe, expect, it } from 'bun:test';

import { classifyExtensionFailure, ExtensionFailure, FAILURE_CLASSES } from '@shared/failure.js';

describe('shared contracts alias', () => {
  it('resolves @shared/* to the shared contract directory', () => {
    expect(FAILURE_CLASSES).toContain('internal');
    expect(classifyExtensionFailure(new ExtensionFailure('config', 'missing', 'missing'))).toBe('config');
  });
});
