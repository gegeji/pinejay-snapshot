#!/usr/bin/env tsx
/**
 * Idempotently register a one-directional agent-to-agent destination
 * (`agent_destinations` row): grants `<from>` permission to send a2a
 * messages to `<to>`. Does not create the reverse grant.
 *
 * Dry-run by default; only `--apply` writes, and an existing (from, to)
 * destination is left as it is. Run with the host stopped; the central DB is a
 * single-writer store. After writing, the destination is projected into every
 * active session's inbound.db, so a running container sees it without a
 * restart.
 *
 * Usage:
 *   pnpm exec tsx scripts/register-a2a-destination.ts <from> <to>            # dry run (default)
 *   pnpm exec tsx scripts/register-a2a-destination.ts <from> <to> --apply    # write (host stopped)
 */
import { fileURLToPath } from 'node:url';

import { getAgentGroup } from '../src/shared/db/agent-groups.js';
import { getSessionsByAgentGroup } from '../src/shared/db/sessions.js';
import { acquireHostMaintenanceLease, type HostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import {
  createDestination,
  getDestinationByName,
  getDestinationByTarget,
  normalizeName,
} from '../src/core/destinations/agent-destinations.js';
import { writeDestinations } from '../src/core/destinations/write-destinations.js';
import { replaceSessionDestinations } from '../src/core/session/session-manager.js';
import { openCentralDb } from './lib/central-db.js';

export type RegisterA2aStatus = 'missing-source' | 'missing-target' | 'already-exists' | 'dry-run' | 'applied';

export interface RegisterA2aResult {
  status: RegisterA2aStatus;
  from: string;
  to: string;
  localName?: string;
  projectedSessions?: string[];
  message: string;
}

type MaintenanceAuthority = Pick<HostMaintenanceLease, 'assertOwned'>;

function dedupeName(base: string, exists: (candidate: string) => boolean): string {
  let candidate = base;
  let suffix = 2;
  while (exists(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix++;
  }
  return candidate;
}

export function registerA2aDestination(
  from: string,
  to: string,
  apply: boolean,
  maintenanceAuthority?: MaintenanceAuthority,
): RegisterA2aResult {
  const fromGroup = getAgentGroup(from);
  if (!fromGroup) {
    return { status: 'missing-source', from, to, message: `Source agent group not found: ${from}` };
  }
  const toGroup = getAgentGroup(to);
  if (!toGroup) {
    return { status: 'missing-target', from, to, message: `Target agent group not found: ${to}` };
  }

  const existing = getDestinationByTarget(from, 'agent', to);
  if (existing) {
    return {
      status: 'already-exists',
      from,
      to,
      localName: existing.local_name,
      message: `${from} already has a destination for ${to} (local_name="${existing.local_name}"). Skipping — idempotent no-op.`,
    };
  }

  const localName = dedupeName(
    normalizeName(toGroup.name || to),
    (candidate) => !!getDestinationByName(from, candidate),
  );

  if (!apply) {
    return {
      status: 'dry-run',
      from,
      to,
      localName,
      message: `[dry-run] Would register ${from} -> ${to} as local_name="${localName}". Re-run with --apply to write.`,
    };
  }

  if (!maintenanceAuthority) {
    throw new Error('Host maintenance lease is required to register an A2A destination');
  }

  maintenanceAuthority.assertOwned();
  createDestination({
    agent_group_id: from,
    local_name: localName,
    target_type: 'agent',
    target_id: to,
    created_at: new Date().toISOString(),
  });

  const projectedSessions: string[] = [];
  for (const session of getSessionsByAgentGroup(from)) {
    if (session.status !== 'active') continue;
    maintenanceAuthority.assertOwned();
    writeDestinations(session, replaceSessionDestinations);
    projectedSessions.push(session.id);
  }

  return {
    status: 'applied',
    from,
    to,
    localName,
    projectedSessions,
    message: `Registered ${from} -> ${to} as local_name="${localName}". Projected into ${projectedSessions.length} active session(s).`,
  };
}

function main(): void {
  const positional = process.argv.slice(2).filter((arg) => arg !== '--apply');
  const apply = process.argv.includes('--apply');
  const [from, to] = positional;
  if (!from || !to) {
    console.error('Usage: pnpm exec tsx scripts/register-a2a-destination.ts <from> <to> [--apply]');
    process.exitCode = 1;
    return;
  }

  const maintenanceLease = apply ? acquireHostMaintenanceLease(process.cwd()) : null;
  try {
    maintenanceLease?.assertOwned();
    openCentralDb({ readonly: !apply });
    const result = registerA2aDestination(from, to, apply, maintenanceLease ?? undefined);
    console.log(result.message);
    if (result.status === 'missing-source' || result.status === 'missing-target') {
      process.exitCode = 1;
    }
  } finally {
    if (maintenanceLease && !maintenanceLease.release()) {
      throw new Error('Host maintenance lock ownership changed before release');
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
