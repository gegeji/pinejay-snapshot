import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const planFile = process.env.CI_PLAN_PATH || path.join(process.env.RUNNER_TEMP || root, '.ci-plan.json');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const hostTestFile = /^(?:(?:src|setup|scripts)\/.*|tests\/(?:e2e\/feed-subsystem|lint\/.*))\.test\.ts$/;
const webTestFile = /^web\/src\/.*\.test\.tsx?$/;

export function classifyChanges(changes, forceFull = false) {
  const plan = {
    full: forceFull,
    host: false,
    web: false,
    container: false,
    e2e: false,
    governance: false,
    docs: false,
  };
  for (const { status, file } of changes) {
    if (/^(docs\/|README(?:[_.-]|$))/.test(file)) {
      plan.docs = true;
      continue;
    }
    if (/^(\.github\/|scripts\/ci-scope(?:\.test)?\.mjs$)/.test(file)) continue;
    if (
      /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.nvmrc|tsconfig[^/]*\.json|vitest\.config\.|tests\/setup\/|src\/shared\/contracts\/|src\/shared\/config\.ts$)/.test(
        file,
      )
    ) {
      plan.full = true;
      continue;
    }
    if (/^[DRC]/.test(status)) plan.full = true;
    if (file.startsWith('web/')) {
      plan.web = true;
      plan.e2e = true;
      plan.governance = true;
    } else if (file.startsWith('container/')) {
      plan.container = true;
      plan.governance = true;
    } else if (/^(src\/|scripts\/|setup\/|tests\/)/.test(file)) {
      plan.host = true;
      plan.governance = true;
      if (/^src\/shared\/i18n\//.test(file)) plan.web = true;
      if (
        /^(src\/(core\/runtime-board|shared\/runtime-board|extensions\/server-login|server-login)\/|tests\/e2e\/)/.test(
          file,
        )
      )
        plan.e2e = true;
    } else if (file.startsWith('architecture/')) {
      plan.governance = true;
    } else {
      plan.full = true;
    }
  }
  if (plan.full) for (const key of Object.keys(plan)) plan[key] = true;
  plan.deps = plan.host || plan.web || plan.container || plan.governance || plan.e2e;
  return plan;
}

export function parseChanges(raw) {
  const fields = raw.split('\0');
  const changes = [];
  for (let i = 0; i < fields.length && fields[i];) {
    const status = fields[i++];
    const file = fields[i++];
    if (!file) throw new Error('Incomplete git change list');
    changes.push({ status, file });
    if (/^[RC]/.test(status)) {
      const destination = fields[i++];
      if (!destination) throw new Error('Incomplete git rename');
      changes.push({ status, file: destination });
    }
  }
  return changes;
}

export function resolveBase(event, eventName, runGit) {
  const base = event.pull_request?.base?.sha ?? event.before;
  if (
    ['schedule', 'workflow_dispatch'].includes(eventName) ||
    !/^[a-f0-9]{40,64}$/.test(base ?? '') ||
    /^0+$/.test(base)
  )
    return null;
  try {
    runGit('cat-file', '-e', `${base}^{commit}`);
    return eventName === 'pull_request' ? runGit('merge-base', base, 'HEAD').trim() : base;
  } catch {
    return null;
  }
}

export function fallbackTests(files, changed, domain) {
  const included = domain === 'web' ? webTestFile : hostTestFile;
  const tests = files.filter((file) => included.test(file));
  const result = new Set();
  for (const { file } of changed) {
    if (included.test(file) && tests.includes(file)) result.add(file);
    const direct = file.replace(/\.(tsx?|m?js)$/, '.test.$1');
    if (tests.includes(direct)) result.add(direct);
    const prefix =
      domain === 'web'
        ? /^web\/src\/([^/]+)\//.exec(file)?.[0]
        : (/^src\/(?:core|extensions|shared)\/[^/]+\//.exec(file)?.[0] ??
          /^(src|setup|scripts|tests)\/[^/]+\//.exec(file)?.[0]);
    const owner = prefix === 'src/server-login/' ? 'src/extensions/server-login/' : prefix;
    if (owner) for (const test of tests) if (test.startsWith(owner)) result.add(test);
  }
  return [...result];
}

export function testFilesFromList(raw) {
  const listed = JSON.parse(raw);
  if (!Array.isArray(listed)) throw new Error('Invalid Vitest test list');
  return listed.map((entry) => {
    const file = typeof entry === 'string' ? entry : entry?.file;
    if (typeof file !== 'string' || !file) throw new Error('Invalid Vitest test file');
    return file;
  });
}

export function selectRelatedTests(listed, tracked, changes, domain) {
  const included = domain === 'web' ? webTestFile : hostTestFile;
  const relevant = changes.filter(({ file }) =>
    domain === 'web' ? /^(web\/|src\/shared\/i18n\/)/.test(file) : /^(src\/|setup\/|scripts\/|tests\/)/.test(file),
  );
  const selected = new Set(listed.filter((file) => included.test(file)));
  for (const change of relevant) {
    const moduleTests = fallbackTests(tracked, [change], domain);
    if (!moduleTests.length) return [];
    for (const file of moduleTests) selected.add(file);
  }
  return [...selected];
}

function createPlan() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const eventName = process.env.GITHUB_EVENT_NAME;
  const base = resolveBase(event, eventName, git);
  const changes = base ? parseChanges(git('diff', '--name-status', '-z', '--find-renames', base, 'HEAD')) : [];
  const forceFull = !base || event.pull_request?.labels?.some((label) => label.name === 'full-ci');
  const plan = { ...classifyChanges(changes, forceFull), base: base ?? 'HEAD', changes };
  fs.writeFileSync(planFile, JSON.stringify(plan));
  if (process.env.GITHUB_OUTPUT)
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(plan)
        .filter(([key]) => key !== 'changes')
        .map(([key, value]) => `${key}=${value}\n`)
        .join(''),
    );
  const summary = `CI scope: ${JSON.stringify({ ...plan, changes: changes.length })}`;
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}

function runTests(domain) {
  if (!['host', 'web'].includes(domain)) throw new Error('Unknown test domain');
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const cli = path.join(root, 'node_modules/vitest/vitest.mjs');
  const config = domain === 'web' ? ['--config', 'web/vitest.config.ts'] : [];
  let selected = [];
  if (!plan.full) {
    const raw = execFileSync(
      process.execPath,
      [cli, 'list', ...config, '--changed', plan.base, '--json', '--filesOnly'],
      { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    const listed = testFilesFromList(raw);
    selected = listed.map((file) => (path.isAbsolute(file) ? path.relative(root, file) : file));
    const tracked = git('ls-files', '-z').split('\0').filter(Boolean);
    selected = selectRelatedTests(selected, tracked, plan.changes, domain);
  }
  console.log(`CI ${domain}: ${selected.length ? `${selected.length} related test files` : 'full domain'}`);
  const result = spawnSync(process.execPath, [cli, 'run', ...config, '--passWithNoTests=false', ...selected], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'plan') createPlan();
  else if (process.argv[2] === 'test') runTests(process.argv[3]);
  else throw new Error('Usage: node scripts/ci-scope.mjs plan|test host|web');
}
