import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class TestStorageIsolationError extends Error {
  readonly name = 'TestStorageIsolationError';
}

export type TestRunner = 'vitest' | 'bun-test' | 'node-env-test';

export interface TestGuardContext {
  env?: NodeJS.ProcessEnv;
  bun?: boolean;
  accountHome?: string | null;
}

export function testRunner(context: TestGuardContext = {}): TestRunner | null {
  const env = context.env ?? process.env;
  if (env.VITEST) return 'vitest';
  if (env.NODE_ENV === 'test') return (context.bun ?? Boolean(process.versions.bun)) ? 'bun-test' : 'node-env-test';
  return null;
}

function accountHome(context: TestGuardContext): string | null {
  if (context.accountHome !== undefined) return context.accountHome;
  try {
    // os.userInfo() reads the user database and ignores HOME, which is exactly
    // what the test setup changes. It throws for a uid without an entry, and
    // such an account has no home declaration to protect.
    return os.userInfo().homedir || null;
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch {
    return null;
  }
}

function realpathAllowingMissing(target: string): string {
  let current = path.resolve(target);
  const trailing: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...trailing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function assertNotAccountDeclaration(file: string, context: TestGuardContext = {}): void {
  const runner = testRunner(context);
  if (!runner) return;
  const home = accountHome(context);
  if (!home) return;
  const target = realpathAllowingMissing(file);
  const forbidden = ['pinejay', 'nanoclaw'].map((dir) =>
    realpathAllowingMissing(path.join(home, '.config', dir, 'storage-roots.json')),
  );
  if (forbidden.includes(target)) {
    throw new TestStorageIsolationError(
      `A test process (${runner}) tried to read this account's storage declaration ${file}. ` +
        'Tests must run with the temporary HOME from tests/setup/isolated-storage.ts so they never ' +
        "resolve the installation's real state and workspace roots.",
    );
  }
}

export const TEST_STORAGE_SANDBOX_ENV = 'PINEJAY_TEST_STORAGE_SANDBOX';

export function assertTestStorageRoots(
  roots: Readonly<Record<string, string>>,
  source: string,
  context: TestGuardContext = {},
): void {
  const runner = testRunner(context);
  if (runner !== 'vitest' && runner !== 'bun-test') return;
  const configured = (context.env ?? process.env)[TEST_STORAGE_SANDBOX_ENV];
  if (!configured) {
    throw new TestStorageIsolationError(
      `${source} resolved storage roots under ${runner} without a test storage sandbox ` +
        `(${TEST_STORAGE_SANDBOX_ENV} is unset). Run the suite with tests/setup/isolated-storage.ts ` +
        'or pass explicit fixture roots.',
    );
  }
  const sandbox = realpathAllowingMissing(configured);
  const outside = Object.entries(roots).filter(([, root]) => !isWithin(sandbox, realpathAllowingMissing(root)));
  if (outside.length > 0) {
    throw new TestStorageIsolationError(
      `${source} resolved ${outside.map(([name, root]) => `${name}=${root}`).join(', ')} outside the test ` +
        `storage sandbox ${sandbox} while running under ${runner}. Tests must use the storage sandbox ` +
        'from tests/setup/isolated-storage.ts or pass explicit fixture roots.',
    );
  }
}
