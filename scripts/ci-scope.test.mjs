import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyChanges,
  parseChanges,
  resolveBase,
  fallbackTests,
  testFilesFromList,
  selectRelatedTests,
} from './ci-scope.mjs';

const plan = (...files) => classifyChanges(files.map((file) => ({ status: 'M', file })));
test('the installed Vitest filesOnly JSON objects are accepted without treating malformed output as empty', () => {
  assert.deepEqual(testFilesFromList('[{"file":"src/example.test.ts"}]'), ['src/example.test.ts']);
  assert.deepEqual(testFilesFromList('["web/src/example.test.tsx"]'), ['web/src/example.test.tsx']);
  assert.deepEqual(testFilesFromList('[]'), []);
  assert.throws(() => testFilesFromList('{}'));
  assert.throws(() => testFilesFromList('[{}]'));
});
test('documentation and workflow-only edits avoid product tests and dependency installs', () => {
  for (const file of [
    ['docs', 'design', 'workflow.md'].join('/'),
    'README_ja.md',
    '.github/workflows/ci.yml',
    'scripts/ci-scope.mjs',
    'scripts/ci-scope.test.mjs',
  ]) {
    const result = plan(file);
    assert.equal(result.deps, false, file);
    assert.equal(result.host, false, file);
    assert.equal(result.e2e, false, file);
  }
});
test('ordinary backend changes select Host without Web/container/E2E', () => {
  const result = plan('src/extensions/feeds/format.ts');
  assert.equal(result.host, true);
  assert.equal(result.web, false);
  assert.equal(result.container, false);
  assert.equal(result.e2e, false);
});
test('runtime Markdown stays in its product domain instead of becoming documentation-only', () => {
  assert.equal(plan('src/extensions/self-mod/agent.md').host, true);
  assert.equal(plan('container/agent-runner/src/shared/mcp-tools/core.instructions.md').container, true);
  assert.equal(plan('unclassified-input.md').full, true);
});
test('Web changes select Web and browser validation without full Host tests', () => {
  const result = plan('web/src/pages/ServerLoginPage.tsx');
  assert.equal(result.host, false);
  assert.equal(result.web, true);
  assert.equal(result.e2e, true);
});
test('container and public API changes preserve their actual validation domains', () => {
  assert.equal(plan('container/agent-runner/src/index.ts').container, true);
  assert.equal(plan('container/agent-runner/src/index.ts').host, false);
  assert.equal(plan('src/extensions/server-login/routes.ts').e2e, true);
  assert.equal(plan('src/shared/i18n/server-login-copy.ts').web, true);
  assert.equal(plan('src/shared/runtime-board/group-config-write.ts').e2e, true);
});
test('a Host test with no Vitest configuration is not selected', () => {
  assert.deepEqual(
    selectRelatedTests([], ['tests/unconfigured.test.ts'], [{ file: 'tests/unconfigured.test.ts' }], 'host'),
    [],
  );
});
test('global dependencies, shared contracts, unknown paths and manual checks retain full coverage', () => {
  for (const file of [
    'package.json',
    'pnpm-lock.yaml',
    'vitest.config.ts',
    'src/shared/contracts/host-service.ts',
    'src/shared/contracts/shared/failure.ts',
    'unknown-input',
  ]) {
    const result = plan(file);
    for (const key of ['full', 'host', 'web', 'container', 'e2e', 'docs'])
      assert.equal(result[key], true, `${file}:${key}`);
  }
  assert.equal(classifyChanges([], true).full, true);
});
test('NUL parsing preserves spaces/newlines and both sides of renames', () => {
  assert.deepEqual(parseChanges('M\0src/a name.ts\0R100\0web/old.ts\0src/new\nname.ts\0D\0src/gone.ts\0'), [
    { status: 'M', file: 'src/a name.ts' },
    { status: 'R100', file: 'web/old.ts' },
    { status: 'R100', file: 'src/new\nname.ts' },
    { status: 'D', file: 'src/gone.ts' },
  ]);
  assert.throws(() => parseChanges('R100\0old.ts\0'));
});
test('deleted/renamed code conservatively selects full coverage but deleted docs do not', () => {
  assert.equal(classifyChanges([{ status: 'D', file: 'src/extensions/feeds/format.ts' }]).full, true);
  assert.equal(classifyChanges([{ status: 'R100', file: 'web/src/a.ts' }]).full, true);
  assert.equal(classifyChanges([{ status: 'D', file: ['docs', 'proposals', 'old.md'].join('/') }]).full, false);
});
test('base resolver uses merge-base for PRs, before for pushes and full for missing/inaccessible history', () => {
  const sha = 'a'.repeat(40);
  const calls = [];
  const run = (...args) => {
    calls.push(args);
    return `${sha}\n`;
  };
  assert.equal(resolveBase({ pull_request: { base: { sha } } }, 'pull_request', run), sha);
  assert.deepEqual(calls[1], ['merge-base', sha, 'HEAD']);
  assert.equal(resolveBase({ before: sha }, 'push', run), sha);
  assert.equal(resolveBase({ before: sha }, 'workflow_dispatch', run), null);
  assert.equal(resolveBase({ before: sha }, 'schedule', run), null);
  assert.equal(resolveBase({ before: '0'.repeat(40) }, 'push', run), null);
  assert.equal(resolveBase({ before: 'untrusted-ref' }, 'push', run), null);
  assert.equal(
    resolveBase({ before: sha }, 'push', () => {
      throw new Error('missing');
    }),
    null,
  );
});
test('unlinked worker changes fall back to their own subsystem rather than silently skipping', () => {
  const files = [
    'src/extensions/server-login/browser.test.ts',
    'src/extensions/server-login/routes.test.ts',
    'src/db.test.ts',
    'web/src/pages/ServerLoginPage.test.tsx',
  ];
  assert.deepEqual(fallbackTests(files, [{ file: 'src/server-login/worker.ts' }], 'host'), files.slice(0, 2));
  assert.deepEqual(fallbackTests(files, [{ file: 'src/unowned-worker.ts' }], 'host'), []);
  assert.deepEqual(fallbackTests(files, [{ file: 'web/src/pages/ServerLoginPage.tsx' }], 'web'), [files[3]]);
});
test('shared copy changes keep the Web fallback to the whole domain', () => {
  const tests = ['web/src/a.test.ts'];
  assert.deepEqual(selectRelatedTests(tests, tests, [{ file: 'src/shared/i18n/runtime-copy.ts' }], 'web'), []);
});
test('mixed linked and unlinked changes include every changed module and new direct test', () => {
  const files = [
    'src/extensions/feeds/format.test.ts',
    'src/extensions/server-login/browser.test.ts',
    'src/new.test.ts',
    'container/agent-runner/src/other.test.ts',
  ];
  assert.deepEqual(
    selectRelatedTests(
      [files[0]],
      files,
      [
        { file: 'src/extensions/feeds/format.ts' },
        { file: 'src/server-login/worker.ts' },
        { file: 'src/new.test.ts' },
        { file: files[3] },
      ],
      'host',
    ),
    files.slice(0, 3),
  );
  assert.deepEqual(
    selectRelatedTests([files[0]], files, [{ file: 'src/extensions/feeds/format.ts' }, { file: 'src/unowned-worker.ts' }], 'host'),
    [],
  );
});
