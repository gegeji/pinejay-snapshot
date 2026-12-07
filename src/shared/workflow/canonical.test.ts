import { describe, expect, it } from 'vitest';

import { resolveCanonicalCheckout } from './canonical.js';
import { checkCanonicalDeployContext } from './checks.js';
import { CANONICAL_BRANCH } from './types.js';
import { CANONICAL_CHECKOUT } from './__fixtures__/paths.js';

describe('resolveCanonicalCheckout', () => {
  it('uses the storage-roots codeRoot on every platform', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(resolveCanonicalCheckout({ platform, readDeclaredCodeRoot: () => '/srv/nanoclaw' })).toBe('/srv/nanoclaw');
    }
  });

  it('refuses to guess a checkout on every platform', () => {
    expect(resolveCanonicalCheckout({ platform: 'darwin', readDeclaredCodeRoot: () => null })).toBeNull();
    expect(resolveCanonicalCheckout({ platform: 'linux', readDeclaredCodeRoot: () => null })).toBeNull();
  });
});

describe('checkCanonicalDeployContext on a declared Linux checkout', () => {
  it('accepts the declared root and refuses any other checkout', () => {
    expect(checkCanonicalDeployContext('/srv/nanoclaw', CANONICAL_BRANCH, '/srv/nanoclaw')).toMatchObject({
      severity: 'pass',
    });
    expect(checkCanonicalDeployContext(CANONICAL_CHECKOUT, CANONICAL_BRANCH, '/srv/nanoclaw')).toMatchObject({
      severity: 'block',
      details: { expected: '/srv/nanoclaw', actual: CANONICAL_CHECKOUT },
    });
  });
});
