import { describe, expect, it } from 'vitest';

import { composeContainerExtensions, defineContainerExtension } from '../shared/container-extensions.js';
import { enabledFeatureContainerExtensions, FEATURE_CONTAINER_EXTENSIONS } from './index.js';

describe('container features of disabled Host extensions', () => {
  it('runs every feature, in list order, when the Host disabled nothing', () => {
    expect(enabledFeatureContainerExtensions({})).toEqual(FEATURE_CONTAINER_EXTENSIONS);
  });

  it('leaves out every feature whose owner is disabled and still composes', () => {
    const extensions = enabledFeatureContainerExtensions({ NANOCLAW_DISABLED_EXTENSIONS: 'chronicle, wiki' });
    const left = FEATURE_CONTAINER_EXTENSIONS.filter((extension) => extension.owner !== 'chronicle');
    expect(extensions).toEqual(left);
    expect(extensions.map((extension) => extension.id)).not.toContain('relation-audit');
    const runtime = composeContainerExtensions(extensions);
    expect([...runtime.observers.keys()]).toEqual(left.map((extension) => extension.id));
  });

  it('never leaves out a part of the loop itself', () => {
    const loopOwned = FEATURE_CONTAINER_EXTENSIONS.filter((extension) => extension.owner === null);
    const everyOwner = FEATURE_CONTAINER_EXTENSIONS.flatMap((extension) => extension.owner ?? []).join(',');
    expect(enabledFeatureContainerExtensions({ NANOCLAW_DISABLED_EXTENSIONS: everyOwner })).toEqual(loopOwned);
  });

  it('requires every container extension to name its owner', () => {
    expect(() => defineContainerExtension({ id: 'x', owner: '' as string | null, setup: () => {} })).toThrow(
      /must name its owning Host extension/,
    );
    expect(() => defineContainerExtension({ id: 'x', owner: undefined as unknown as null, setup: () => {} })).toThrow(
      /must name its owning Host extension/,
    );
  });
});
