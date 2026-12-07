import fs from 'node:fs';
import path from 'node:path';
import { knownErrorBody } from '../../core/runtime-board/http-errors.js';

export function readDevelopmentSource(root: string, source: string): { status: number; body: Record<string, unknown> } {
  const unavailable = (error: string, code: Parameters<typeof knownErrorBody>[1]) => ({
    status: 404,
    body: { ...knownErrorBody(error, code), sourcePath: source, resolver: 'docs/README.md' },
  });
  const sourceFile = source.split('#', 1)[0];
  if (
    !/^(docs|coordination)\/.+\.md$/.test(sourceFile) ||
    sourceFile.split('/').includes('..') ||
    sourceFile.includes('\\')
  ) {
    return unavailable('This source is not a local documentation file', 'development_source_not_local');
  }
  const canonicalRoot = fs.realpathSync(root);
  const target = path.join(canonicalRoot, sourceFile);
  if (!fs.existsSync(target))
    return unavailable(
      'Source is no longer in the current checkout; consult the documentation archive resolver',
      'development_source_archived',
    );
  const realTarget = fs.realpathSync(target);
  const relative = path.relative(canonicalRoot, realTarget);
  if (
    !/^(docs|coordination)\/.+\.md$/.test(relative) ||
    relative.split('/').includes('..') ||
    !fs.statSync(realTarget).isFile()
  ) {
    return unavailable('Source resolves outside the documentation directories', 'development_source_not_local');
  }
  return { status: 200, body: { sourcePath: source, markdown: fs.readFileSync(realTarget, 'utf8') } };
}
