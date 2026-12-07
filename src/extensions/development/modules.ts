import fs from 'node:fs';
import path from 'node:path';

export function designModuleKeys(root: string): Set<string> {
  const directory = path.join(root, 'docs', 'design');
  return new Set(
    fs
      .readdirSync(directory)
      .filter((file) => file.endsWith('.md') && file !== 'README.md')
      .map((file) => file.slice(0, -'.md'.length).replace(/^\d+-/, '')),
  );
}

export function requireDesignModule(root: string, key: string): void {
  if (!designModuleKeys(root).has(key))
    throw new Error(`Unknown module ${key}; use the slug of a docs/design module document`);
}
