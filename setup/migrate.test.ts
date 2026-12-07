import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';

const script = fs.readFileSync(path.join(__dirname, 'migrate.ts'), 'utf8');

describe('setup/migrate.ts failure-path spinner stops', () => {
  it('imports stopFailed from lib/runner alongside fail', () => {
    expect(script).toMatch(/import\s*{\s*ensureAnswer,\s*fail,\s*stopFailed\s*}\s*from\s*'\.\/lib\/runner\.js';/);
  });

  it('routes the extract-step failure through stopFailed, not a bare spinner stop', () => {
    expect(script).not.toContain("s.stop('Extract failed.');");
    expect(script).toContain("stopFailed(s, 'Extract failed.');");
  });

  it('routes the guide-step failure through stopFailed, not a bare spinner stop', () => {
    expect(script).not.toContain("s.stop('Guide write failed.');");
    expect(script).toContain("stopFailed(s, 'Guide write failed.');");
  });

  it('routes the seed-step failure through stopFailed, not a bare spinner stop', () => {
    expect(script).not.toContain("s.stop('Seed failed.');");
    expect(script).toContain("stopFailed(s, 'Seed failed.');");
  });

  it('routes the verify-step build/test failure through stopFailed, not a bare ternary spinner stop', () => {
    expect(script).not.toContain("s.stop(buildOk && testsOk ? 'Build + tests passed.' : 'Build/tests had issues.');");
    expect(script).toContain("stopFailed(s, 'Build/tests had issues.');");
    expect(script).toContain("s.stop('Build + tests passed.');");
  });
});
