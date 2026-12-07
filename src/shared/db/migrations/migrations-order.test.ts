import { describe, expect, it } from 'vitest';

import { EXTENSION_MIGRATIONS } from '../../extension-host/extension-migrations.generated.js';
import { coreMigrations, mergeMigrations, migrations, type Migration } from './index.js';

describe('migration barrel ordering', () => {
  it('is non-decreasing by declared version', () => {
    const inversions = migrations
      .map((m, index) => ({ index, name: m.name, version: m.version }))
      .filter((entry, index) => index > 0 && entry.version < migrations[index - 1].version)
      .map(
        (entry) =>
          `${migrations[entry.index - 1].name}(v${migrations[entry.index - 1].version}) → ${entry.name}(v${entry.version})`,
      );

    expect(inversions).toEqual([]);
  });

  it('has a unique name per migration, since that is what the runner gates on', () => {
    const names = migrations.map((m) => m.name);
    expect(names).toHaveLength(new Set(names).size);
  });

  it('declares a positive integer version for every entry', () => {
    const bad = migrations.filter((m) => !Number.isInteger(m.version) || m.version <= 0).map((m) => m.name);
    expect(bad).toEqual([]);
  });
});

describe('migration merge', () => {
  const m = (name: string, version: number): Migration => ({ name, version, up: () => undefined });

  it('merges extension lists into the core list by version, core first on a tie', () => {
    const merged = mergeMigrations(
      [m('core-1', 1), m('core-5', 5), m('core-9', 9)],
      [
        { directory: 'a', migrations: [m('a-5', 5), m('a-7', 7)] },
        { directory: 'b', migrations: [m('b-2', 2), m('b-12', 12)] },
      ],
    );
    expect(merged.map((entry) => entry.name)).toEqual(['core-1', 'b-2', 'core-5', 'a-5', 'a-7', 'core-9', 'b-12']);
  });

  it('applies the extension migrations in a fixed order', () => {
    const declared = new Set(EXTENSION_MIGRATIONS.flatMap((entry) => entry.migrations));
    expect(migrations.filter((migration) => declared.has(migration)).map((migration) => migration.name)).toEqual([
      'widgets',
      'widget-png-cache',
      'widget-soft-delete',
      'widget-marker-verifications',
      'widget-visual-reviews',
      'widget-route-verifications',
      'widget-map-review-views',
      'widget-style-review-verdicts',
      'host-weather-alert-monitor',
      'weather-alert-location-providers',
      'weather-alert-provider-config',
      'weather-alert-shared-source-locations',
      'weather-alert-risk-liveness',
      'weather-source-health-budget',
      'widget-png-file-cache',
      'widget-publications',
      'widget-origin',
      'widget-prompt-requests',
      'widget-artifact-kind',
      'widget-html-updated-at',
      'weather-alert-records',
      'word-daily-pushes',
      'review-suggestions',
      'review-run-report',
      'drop-retired-review-switches',
      'widget-visual-directions',
      'hermes-review-items',
      'hermes-review-trail',
      'widget-copy-review-verdicts',
      'widget-review-trail',
      'widget-direction-draws',
      'weather-rain-notices',
      'weather-digest-days',
      'widget-review-models',
      'widget-style-sets',
      'wordbank-backfill',
      'widget-replacements',
    ]);
  });

  it('includes every extension migration in the apply order', () => {
    for (const entry of EXTENSION_MIGRATIONS) {
      for (const migration of entry.migrations) expect(migrations).toContain(migration);
    }
    expect(migrations).toHaveLength(
      coreMigrations.length + EXTENSION_MIGRATIONS.reduce((total, entry) => total + entry.migrations.length, 0),
    );
  });
});
