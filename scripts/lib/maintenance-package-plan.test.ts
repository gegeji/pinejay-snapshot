import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createPackageMutationPlan } from './maintenance-package-plan.js';

const roots: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-package-plan-test-'));
  roots.push(root);
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"fixture","dependencies":{"keep":"1.0.0"}}\n');
  fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'before\n');
  return fs.realpathSync(root);
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('offline package mutation planning', () => {
  it('returns declared package bytes and a lockfile produced outside the checkout', () => {
    const root = makeRoot();
    let plannerCwd = '';
    const plan = createPackageMutationPlan(root, { install: { added: '2.0.0' } }, (command, args, cwd) => {
      expect(fs.realpathSync(command)).toBe(fs.realpathSync(process.execPath));
      expect(path.basename(args[0]!)).toMatch(/pnpm/);
      expect(args.slice(1)).toEqual(['install', '--lockfile-only', '--ignore-scripts']);
      plannerCwd = cwd;
      expect(path.relative(root, cwd).startsWith('..')).toBe(true);
      fs.writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), 'planned\n');
    });

    expect(JSON.parse(plan.packageJson.toString('utf8')).dependencies).toEqual({ keep: '1.0.0', added: '2.0.0' });
    expect(plan.lockfile.toString('utf8')).toBe('planned\n');
    expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toContain('"keep"');
    expect(fs.readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8')).toBe('before\n');
    expect(fs.existsSync(plannerCwd)).toBe(false);
  });

  it('fails closed when the planner changes anything except the declared lockfile', () => {
    const root = makeRoot();
    expect(() =>
      createPackageMutationPlan(root, { remove: ['keep'] }, (_command, _args, cwd) => {
        fs.writeFileSync(path.join(cwd, 'package.json'), '{"name":"tampered"}\n');
      }),
    ).toThrow(/outside the declared dependency edit/);
    expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toContain('"keep"');
  });
});
