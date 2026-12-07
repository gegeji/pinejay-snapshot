/**
 * Read-only preview of the group configuration cutover (migration 139).
 *
 *   pnpm exec tsx scripts/preview-group-config-cutover.ts --db <copy of the central DB> \
 *     [--workspace-root <workspace root>] [--json]
 *
 * Runs the migration's own plan against a copy of the central database and
 * prints what it would write: per group the read mode, routes before and
 * after, deleted routes, default route changes, file-only keys imported, image
 * tags moved, session pins cleared and the outlets deleted because their
 * protocol family is neither anthropic nor openai. Opens the database read-only and writes
 * nothing. Without --workspace-root the container.json file-only keys are not
 * checked and the output says so.
 */
import Database from 'better-sqlite3';

import { planGroupConfigCutover, type CutoverPlan } from '../src/shared/db/group-config-cutover.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const dbPath = arg('--db');
if (!dbPath) {
  console.error('usage: preview-group-config-cutover --db <copy of the central DB> [--workspace-root <dir>] [--json]');
  process.exit(2);
}
const workspaceRoot = arg('--workspace-root') ?? null;
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
let plan: CutoverPlan;
try {
  plan = planGroupConfigCutover(db, workspaceRoot);
} finally {
  db.close();
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}

const groups = plan.groups;
const count = (f: (g: (typeof groups)[number]) => boolean) => groups.filter(f).length;
const channels = new Map<string, number>();
for (const g of groups) {
  const routes = (g.config.runtimeRoutes as { routes?: Record<string, { channel: string }> } | undefined)?.routes ?? {};
  for (const r of Object.values(routes)) channels.set(r.channel, (channels.get(r.channel) ?? 0) + 1);
}
const deleted = groups.flatMap((g) => g.deletedRoutes.map((d) => ({ group: g, d })));

console.log('Group configuration cutover preview (read-only)');
console.log(`groups: ${groups.length}`);
console.log(`  legacy read mode: ${count((g) => g.readerMode === 'legacy')}`);
console.log(`  revision read mode: ${count((g) => g.readerMode === 'revision')}`);
console.log(
  `  revision mode without an active revision (could not start before): ${count((g) => g.revisionModeWithoutActive)}`,
);
console.log(`routes before: ${groups.reduce((n, g) => n + g.routesBefore, 0)}`);
console.log(`routes after: ${[...channels.values()].reduce((a, b) => a + b, 0)}`);
for (const [channel, n] of [...channels].sort()) console.log(`  ${channel}: ${n}`);
console.log(`routes deleted: ${deleted.length}`);
for (const { group, d } of deleted) {
  console.log(
    `  ${group.agentGroupId} (${group.name}) route ${d.routeId}: runtime=${d.runtime} auth=${d.authMode} outlet=${d.outlet} model=${d.model} reason=${d.reason}`,
  );
}
const defaultChanged = groups.filter((g) => g.defaultRouteBefore !== g.defaultRouteAfter);
console.log(`groups whose default route changes: ${defaultChanged.length}`);
for (const g of defaultChanged) {
  console.log(
    `  ${g.agentGroupId} (${g.name}): ${g.defaultRouteBefore ?? 'none'} -> ${g.defaultRouteAfter ?? 'none (no route left; cannot start until a route is configured)'}`,
  );
}
console.log(`groups with no route after: ${count((g) => !g.defaultRouteAfter)}`);
for (const g of groups.filter((x) => !x.defaultRouteAfter)) console.log(`  ${g.agentGroupId} (${g.name})`);
console.log(`session pins cleared: ${plan.pinsToClear.length}`);
for (const p of plan.pinsToClear) console.log(`  ${p.agentGroupId} session ${p.sessionId} pinned ${p.routeId}`);
console.log(`image tags moved: ${count((g) => !!g.imageTag)}`);
console.log(`outlets deleted (protocol family not anthropic or openai): ${plan.deletedOutlets.length}`);
for (const o of plan.deletedOutlets) {
  console.log(`  ${o.id}: family=${o.protocolFamily} upstream=${o.upstream} credential env var=${o.authEnvVar}`);
  console.log(
    `    credential pool rows deleted: ${o.credentialEnvVars.length ? o.credentialEnvVars.join(', ') : 'none'}`,
  );
  console.log(`    fallback cleared on: ${o.fallbackOf.length ? o.fallbackOf.join(', ') : 'none'}`);
  console.log(
    `    routes naming it (deleted): ${o.routes.length ? o.routes.map((r) => `${r.agentGroupId}/${r.routeId}`).join(', ') : 'none'}`,
  );
}
const dropped = groups.filter((g) => g.rowValuesDropped.length > 0);
console.log(
  `revision-mode groups whose container_configs row differs from the revision that runs (row value dropped): ${dropped.length}`,
);
for (const g of dropped) {
  const parts = g.rowValuesDropped.map(
    (d) => `${d.field}: row=${JSON.stringify(d.row)} kept=${JSON.stringify(d.kept)}`,
  );
  console.log(`  ${g.agentGroupId}: ${parts.join('; ')}`);
}
const keyCounts = new Map<string, number>();
for (const g of groups) for (const k of g.keysDropped) keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1);
console.log('old keys not carried over (groups per key):');
for (const [k, n] of [...keyCounts].sort()) console.log(`  ${k}: ${n}`);
if (workspaceRoot) {
  const withKeys = groups.filter((g) => g.fileKeys.length > 0);
  const count = (action: string) => withKeys.flatMap((g) => g.fileKeys).filter((k) => k.action === action).length;
  console.log(
    `container.json file-only values: ${withKeys.length} group(s); imported ${count('imported')}, already in the revision ${count('same')}, revision value kept ${count('kept-revision')}`,
  );
  for (const g of withKeys) {
    const parts = g.fileKeys.map((k) =>
      k.action === 'kept-revision'
        ? `${k.key}=${JSON.stringify(k.value)} not imported (ran on revision value ${JSON.stringify(k.revisionValue)})`
        : `${k.key}=${JSON.stringify(k.value)} ${k.action === 'imported' ? 'imported' : 'already in revision'}`,
    );
    console.log(`  ${g.agentGroupId} (${g.readerMode}): ${parts.join('; ')}`);
  }
} else {
  console.log('container.json file-only keys: not checked (no --workspace-root)');
}
console.log('per group (read mode, default route -> channel/model, effort):');
for (const g of groups) {
  const routes = g.config.runtimeRoutes as
    { defaultRoute: string; routes: Record<string, { channel: string; model: string }> } | undefined;
  const d = routes ? routes.routes[routes.defaultRoute] : undefined;
  console.log(
    `  ${g.agentGroupId}: ${g.readerMode}, ${routes ? `${routes.defaultRoute} -> ${d!.channel} ${d!.model}` : 'no route'}, effort=${String(g.config.effort ?? 'default')}`,
  );
}
