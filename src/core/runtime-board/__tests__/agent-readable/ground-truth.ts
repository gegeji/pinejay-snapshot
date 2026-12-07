import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const FIXTURES_DIR = new URL('../../../../../web/e2e/fixtures/', import.meta.url);

export function readFixture(name: string): FixtureEnvelope {
  return JSON.parse(fs.readFileSync(fileURLToPath(new URL(`${name}.json`, FIXTURES_DIR)), 'utf8')) as FixtureEnvelope;
}

export interface FixtureEvent {
  kind: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  occurredAt?: string;
  agentGroupId?: string;
  sessionId?: string;
  taskId?: string;
  causationId?: string;
  summary?: string;
  detail?: Record<string, unknown>;
}

export interface FixtureEnvelope {
  name: string;
  description?: string;
  events: FixtureEvent[];
  syntheticStaleSessions?: string[];
}

export function stuckDeliveryGroundTruth(fixture: FixtureEnvelope): { sessionId: string; reason: string }[] {
  return fixture.events
    .filter((e) => e.kind === 'delivery.permanent-cancelled')
    .map((e) => ({
      sessionId: e.sessionId!,
      reason: (e.detail as Record<string, unknown>)?.reason as string,
    }));
}

export function staleHeartbeatGroundTruth(fixture: FixtureEnvelope): { sessionId: string }[] {
  return (fixture.syntheticStaleSessions ?? []).map((sessionId) => ({ sessionId }));
}

export function topErrorAgentGroupGroundTruth(
  fixture: FixtureEnvelope,
  sinceMs = 60 * 60 * 1000,
): { agentGroupId: string; kinds: string[] } | null {
  const cutoff = Date.now() - sinceMs;
  const byGroup = new Map<string, Set<string>>();

  for (const e of fixture.events) {
    if (e.severity !== 'error') continue;
    if (e.occurredAt && Date.parse(e.occurredAt) < cutoff) continue;
    if (!e.agentGroupId) continue;
    const set = byGroup.get(e.agentGroupId) ?? new Set<string>();
    set.add(e.kind);
    byGroup.set(e.agentGroupId, set);
  }

  let winner: { agentGroupId: string; kinds: string[] } | null = null;
  let max = -1;
  for (const [g, kinds] of byGroup) {
    if (kinds.size > max) {
      max = kinds.size;
      winner = { agentGroupId: g, kinds: [...kinds].sort() };
    }
  }
  return winner;
}

export function score<T>(actual: T[], expected: T[], key: (x: T) => string): { precision: number; recall: number } {
  const A = new Set(actual.map(key));
  const E = new Set(expected.map(key));
  const tp = [...A].filter((x) => E.has(x)).length;
  return {
    precision: A.size === 0 ? 0 : tp / A.size,
    recall: E.size === 0 ? 0 : tp / E.size,
  };
}
