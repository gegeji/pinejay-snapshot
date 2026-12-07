import fs from 'fs';
import path from 'path';

const FORK_PREFIX = 'nano-';
const FORK_VERSION_RE = /nano-(\d+)\.(\d+)\.(\d+)/;

export interface ForkVersion {
  major: number;
  minor: number;
  patch: number;
}

export function parseForkVersion(value: string): ForkVersion {
  const match = FORK_VERSION_RE.exec(value);
  if (!match) throw new Error(`Not a fork version (expected nano-x.y.z): ${value}`);
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function formatForkVersion(version: ForkVersion): string {
  return `${FORK_PREFIX}${version.major}.${version.minor}.${version.patch}`;
}

export function numericVersion(version: ForkVersion): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

export function bumpPatch(version: ForkVersion): ForkVersion {
  return { major: version.major, minor: version.minor, patch: version.patch + 1 };
}

interface PackageJsonShape {
  forkVersion?: string;
  version?: string;
  [key: string]: unknown;
}

export function bumpForkVersionPatch(root: string): { previous: string; next: string } | null {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  const raw = fs.readFileSync(pkgPath, 'utf8');
  const pkg = JSON.parse(raw) as PackageJsonShape;
  const currentStr = pkg.forkVersion ?? (pkg.version ? `${FORK_PREFIX}${pkg.version}` : null);
  if (!currentStr) throw new Error('package.json has neither forkVersion nor version to bump');
  const current = parseForkVersion(currentStr);
  const next = bumpPatch(current);
  pkg.forkVersion = formatForkVersion(next);
  pkg.version = numericVersion(next);
  const trailing = raw.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}${trailing}`);
  return { previous: formatForkVersion(current), next: formatForkVersion(next) };
}
