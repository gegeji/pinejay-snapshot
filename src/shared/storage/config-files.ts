import fs from 'node:fs';
import path from 'node:path';

import { resolveStoragePath, storageRoots, type StorageRoots } from './roots.js';

export const CURATION_RULES_FILE = 'curation_rules.md';

const CURATION_RULES_TEMPLATE = path.join('config', 'curation_rules.template.md');

export function curationRulesPath(roots: StorageRoots = storageRoots()): string {
  return resolveStoragePath(roots, 'config', CURATION_RULES_FILE);
}

export function ensureConfigFiles(roots: StorageRoots = storageRoots()): string[] {
  const created: string[] = [];
  const targets: Array<{ relative: string; template: string }> = [
    { relative: CURATION_RULES_FILE, template: CURATION_RULES_TEMPLATE },
  ];

  for (const target of targets) {
    const livePath = resolveStoragePath(roots, 'config', target.relative);
    if (fs.existsSync(livePath)) continue;
    const templatePath = resolveStoragePath(roots, 'code', target.template);
    if (!fs.existsSync(templatePath)) {
      throw new Error(`Config template missing from the product checkout: ${templatePath}`);
    }
    fs.mkdirSync(path.dirname(livePath), { recursive: true, mode: 0o700 });
    fs.copyFileSync(templatePath, livePath, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(livePath, 0o600);
    created.push(livePath);
  }
  return created;
}
