import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runTrustedPnpm } from '../../src/shared/host-runtime/trusted-package-manager.js';

export type PackagePlanCommandRunner = (command: string, args: string[], cwd: string) => void;

interface PackageJsonShape {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  [key: string]: unknown;
}

export interface PackageMutationPlan {
  packageJson: Buffer;
  lockfile: Buffer;
}

function readOrdinaryFile(target: string, required = true): Buffer | null {
  let fd: number;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error(`Package-plan input is not an ordinary singleton file: ${target}`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writePrivateFile(target: string, contents: Buffer): void {
  fs.writeFileSync(target, contents, { flag: 'wx', mode: 0o600 });
  fs.chmodSync(target, 0o600);
}

function packageJsonWithChanges(
  current: Buffer,
  install: Readonly<Record<string, string>>,
  remove: readonly string[],
): Buffer {
  const parsed = JSON.parse(current.toString('utf8')) as PackageJsonShape;
  for (const name of remove) {
    delete parsed.dependencies?.[name];
    delete parsed.devDependencies?.[name];
    delete parsed.optionalDependencies?.[name];
  }
  if (Object.keys(install).length > 0) {
    parsed.dependencies ??= {};
    for (const [name, version] of Object.entries(install)) parsed.dependencies[name] = version;
  }
  return Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`);
}

export function createPackageMutationPlan(
  projectRootInput: string,
  changes: { install?: Readonly<Record<string, string>>; remove?: readonly string[] },
  run: PackagePlanCommandRunner,
): PackageMutationPlan {
  const projectRoot = fs.realpathSync(path.resolve(projectRootInput));
  const currentPackage = readOrdinaryFile(path.join(projectRoot, 'package.json'))!;
  const currentLock = readOrdinaryFile(path.join(projectRoot, 'pnpm-lock.yaml'))!;
  const expectedPackage = packageJsonWithChanges(currentPackage, changes.install ?? {}, changes.remove ?? []);
  const planRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-package-plan-'));
  fs.chmodSync(planRoot, 0o700);
  try {
    writePrivateFile(path.join(planRoot, 'package.json'), expectedPackage);
    writePrivateFile(path.join(planRoot, 'pnpm-lock.yaml'), currentLock);
    for (const relativePath of ['pnpm-workspace.yaml', '.npmrc']) {
      const contents = readOrdinaryFile(path.join(projectRoot, relativePath), false);
      if (contents) writePrivateFile(path.join(planRoot, relativePath), contents);
    }
    runTrustedPnpm(run, ['install', '--lockfile-only', '--ignore-scripts'], planRoot);
    const plannedPackage = readOrdinaryFile(path.join(planRoot, 'package.json'))!;
    if (!plannedPackage.equals(expectedPackage)) {
      throw new Error('Package planner changed package.json outside the declared dependency edit');
    }
    const plannedLock = readOrdinaryFile(path.join(planRoot, 'pnpm-lock.yaml'))!;
    return { packageJson: plannedPackage, lockfile: plannedLock };
  } finally {
    fs.rmSync(planRoot, { recursive: true, force: true });
  }
}
