import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { ContainerMountContribution } from '../../shared/contracts/host-service.js';
import { INSPECTION_AGENT_GROUP } from '../../shared/contracts/issue-inspection.js';

export const INSPECTION_GROUP = INSPECTION_AGENT_GROUP;
export interface InspectionSource {
  revision: string;
  directory: string;
}

function modeTree(directory: string, writable: boolean): void {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) modeTree(file, writable);
    else fs.chmodSync(file, writable ? 0o600 : 0o444);
  }
  fs.chmodSync(directory, writable ? 0o700 : 0o555);
}

export function prepareInspectionSource(codeRoot: string, stateRoot: string): InspectionSource {
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: codeRoot, encoding: 'utf8' }).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Invalid deployment revision');
  const root = path.join(stateRoot, 'inspection-source');
  fs.mkdirSync(root, { recursive: true });
  const directory = path.join(root, revision);
  if (!fs.existsSync(directory)) {
    const staging = fs.mkdtempSync(path.join(root, '.export-'));
    try {
      const archive = execFileSync('git', ['archive', '--format=tar', revision], {
        cwd: codeRoot,
        maxBuffer: 128 * 1024 * 1024,
      });
      execFileSync('tar', ['-xf', '-', '-C', staging], { input: archive });
      const check = (dir: string): void => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, e.name);
          if (e.isSymbolicLink()) {
            const target = fs.realpathSync(file);
            if (!target.startsWith(fs.realpathSync(staging) + path.sep))
              throw new Error('Source archive contains an external link');
          } else if (e.isDirectory()) check(file);
        }
      };
      check(staging);
      modeTree(staging, false);
      fs.renameSync(staging, directory);
    } catch (error) {
      modeTree(staging, true);
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }
  const previous = fs
    .readdirSync(root)
    .filter((name) => /^[a-f0-9]{40}$/.test(name) && name !== revision)
    .sort((a, b) => fs.statSync(path.join(root, b)).mtimeMs - fs.statSync(path.join(root, a)).mtimeMs);
  for (const name of previous.slice(1)) {
    modeTree(path.join(root, name), true);
    fs.rmSync(path.join(root, name), { recursive: true });
  }
  return { revision, directory };
}

export function inspectionSourceAt(current: InspectionSource, revision: string): InspectionSource | null {
  if (revision === current.revision) return current;
  if (!/^[a-f0-9]{40}$/.test(revision)) return null;
  const directory = path.join(path.dirname(current.directory), revision);
  return fs.existsSync(directory) && fs.statSync(directory).isDirectory() ? { revision, directory } : null;
}

export function inspectionSourceMounts(group: string, source: InspectionSource | null): ContainerMountContribution[] {
  return group === INSPECTION_GROUP && source
    ? [{ hostPath: source.directory, containerPath: '/workspace/source', readonly: true }]
    : [];
}
