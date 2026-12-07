import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const SCRIPT_ASSERT_COUNTS: Record<string, number> = {
  'backfill-usage-turns.ts': 2,
  'register-a2a-destination.ts': 3,
  'migration-snapshot.ts': 2,
  'migration-rewrite-paths.ts': 3,
};

describe('offline maintenance script lock contract', () => {
  it('keeps protected capability creation and acquisition inside the controlled worker/holder entrypoints', () => {
    const files = fs.readFileSync(path.join(process.cwd(), 'architecture', 'ownership.json'), 'utf8');
    expect(files).toContain('host-maintenance-lease-workers');

    const production = fs
      .readdirSync(path.join(process.cwd(), 'scripts'), { recursive: true })
      .map(String)
      .filter((file) => file.endsWith('.ts') && !file.includes('.test.'));
    const protectedAcquirers: string[] = [];
    const capabilityIssuers: string[] = [];
    for (const relative of production) {
      const source = fs.readFileSync(path.join(process.cwd(), 'scripts', relative), 'utf8');
      if (source.includes('acquireProtectedHostMaintenanceLease')) protectedAcquirers.push(relative);
      if (source.includes('createHostMaintenanceCapability')) capabilityIssuers.push(relative);
    }
    expect(protectedAcquirers.sort()).toEqual([
      'hold-host-maintenance.ts',
      'lib/stage4e-rollback.ts',
      'run-host-maintenance-command.ts',
    ]);
    expect(capabilityIssuers.sort()).toEqual(['launch-host-maintenance-command.ts', 'launch-stage4e-rollback.ts']);
  });

  for (const [scriptName, expectedAssertCount] of Object.entries(SCRIPT_ASSERT_COUNTS)) {
    it(`${scriptName} locks only its write mode and checks ownership through release`, () => {
      const source = fs.readFileSync(path.join(import.meta.dirname, scriptName), 'utf8');
      const acquisitions = source.match(/acquireHostMaintenanceLease\(process\.cwd\(\)\)/g) ?? [];
      const ownershipChecks = source.match(/\.assertOwned\(\);/g) ?? [];

      expect(acquisitions).toHaveLength(1);
      expect(source).toMatch(/(?:APPLY|apply) \? acquireHostMaintenanceLease\(process\.cwd\(\)\) : null/);
      expect(ownershipChecks).toHaveLength(expectedAssertCount);
      expect(source).toContain('finally {');
      expect(source).toContain('if (maintenanceLease && !maintenanceLease.release()) {');
      expect(source).toContain("throw new Error('Host maintenance lock ownership changed before release');");
    });
  }
});
