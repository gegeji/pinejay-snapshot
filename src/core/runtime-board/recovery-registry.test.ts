import { problemCopyResources } from '../../shared/i18n/problem-copy.js';
import { describe, expect, it } from 'vitest';
import i18next from 'i18next';
import { renderMessage } from '../../shared/i18n/render.js';
import { translationResources } from '../../shared/i18n/resources.js';

import { ALL_KINDS } from '../../shared/contracts/shared/runtime-event-kinds.js';
import { builtInHostRegistrations } from '../extension-runtime/built-in-registrations.js';
import { WEATHER_EVENT_KINDS } from '../../extensions/weather-alerts/event-kinds.js';
import { issueSignature } from './issue-signature.js';
import {
  MODULE_OWNERS,
  RECOVERY_REGISTRY,
  SUCCESS_ONLY_KINDS,
  SUCCESS_ONLY_OWNERS,
  getRecoveryEntry,
  installRegisteredEventKinds,
  isSuccessOnlyKind,
  recoveryEntries,
  successOnlyOwner,
} from './recovery-registry.js';
import type { EventView } from './types-v2.js';

installRegisteredEventKinds(builtInHostRegistrations.eventKinds);

describe('recovery-registry exhaustiveness', () => {
  it('preserves every recovery instruction when typed Chinese copy replaces legacy text', async () => {
    const engine = i18next.createInstance();
    await engine.init({ resources: translationResources, lng: 'zh-CN', interpolation: { escapeValue: false } });
    for (const [kind, entry] of recoveryEntries()) {
      expect(entry.nextStepMessage, kind).toBeDefined();
      expect(renderMessage(engine, entry.nextStepMessage!), kind).toBe(entry.nextStep);
    }
  });
  it('every known runtime-event kind is registered or declared success-only, never both', () => {
    const unclassified = ALL_KINDS.filter((kind) => !getRecoveryEntry(kind) && !isSuccessOnlyKind(kind));
    expect(unclassified).toEqual([]);

    const both = ALL_KINDS.filter((kind) => getRecoveryEntry(kind) && isSuccessOnlyKind(kind));
    expect(both).toEqual([]);
  });

  it('every registry entry declares a positive TTL and a non-empty next step', () => {
    for (const [kind, entry] of recoveryEntries()) {
      expect(entry.expireAfterDays, `${kind}.expireAfterDays`).toBeGreaterThan(0);
      expect(entry.nextStep.trim().length, `${kind}.nextStep`).toBeGreaterThan(0);
      expect(entry.nextStepMessage, `${kind}.nextStepMessage`).toBeDefined();
    }
  });

  it('every recoveredBy signal names a kind that itself exists in ALL_KINDS', () => {
    const known = new Set(ALL_KINDS);
    for (const [kind, entry] of recoveryEntries()) {
      if (entry.recoveredBy) expect(known.has(entry.recoveredBy.kind), `${kind}.recoveredBy.kind`).toBe(true);
    }
  });

  it('every registry entry declares a non-empty owner that is a real ModuleOwner', () => {
    const validOwners = new Set<string>(MODULE_OWNERS);
    for (const [kind, entry] of Object.entries(RECOVERY_REGISTRY)) {
      expect(typeof entry.owner, `${kind}.owner`).toBe('string');
      expect(entry.owner.trim().length, `${kind}.owner`).toBeGreaterThan(0);
      expect(validOwners.has(entry.owner), `${kind}.owner (${entry.owner}) must be a MODULE_OWNERS member`).toBe(true);
    }
  });

  it('SUCCESS_ONLY_OWNERS covers exactly SUCCESS_ONLY_KINDS, with valid owners', () => {
    const validOwners = new Set<string>(MODULE_OWNERS);
    const successKinds = new Set(SUCCESS_ONLY_KINDS);
    const ownerKinds = new Set(Object.keys(SUCCESS_ONLY_OWNERS));

    const missingOwner = [...successKinds].filter((kind) => !ownerKinds.has(kind));
    expect(missingOwner, 'SUCCESS_ONLY_KINDS entries with no SUCCESS_ONLY_OWNERS entry').toEqual([]);

    const extraOwner = [...ownerKinds].filter((kind) => !successKinds.has(kind));
    expect(extraOwner, 'SUCCESS_ONLY_OWNERS entries not in SUCCESS_ONLY_KINDS').toEqual([]);

    for (const [kind, owner] of Object.entries(SUCCESS_ONLY_OWNERS)) {
      expect(typeof owner, `${kind}.owner`).toBe('string');
      expect((owner as string).trim().length, `${kind}.owner`).toBeGreaterThan(0);
      expect(validOwners.has(owner as string), `${kind}.owner (${owner}) must be a MODULE_OWNERS member`).toBe(true);
    }
  });
});

it('keeps configurable backup guidance and resume-only task guidance aligned with legacy projection', () => {
  expect(getRecoveryEntry('backup.stale')!.nextStep).toContain('NANOCLAW_BACKUP_DIR');
  expect(getRecoveryEntry('backup.stale')!.nextStep).not.toContain('~/Backups/');
  expect(RECOVERY_REGISTRY['schedule.task-parked']!.nextStep).toContain('再决定用 resume_task 恢复，或放弃该次执行');
});

it('renders every real recovery registration from all four native domain resources', async () => {
  const engine = i18next.createInstance();
  await engine.init({
    resources: problemCopyResources,
    lng: 'zh-CN',
    fallbackLng: false,
    interpolation: { escapeValue: false },
  });
  const gaps: string[] = [];
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
    await engine.changeLanguage(locale);
    for (const [kind, entry] of recoveryEntries()) {
      const text = renderMessage(engine, entry.nextStepMessage!, (key) => gaps.push(key));
      expect(text, kind).not.toBe(entry.nextStepMessage!.key);
      expect(text, kind).not.toContain('{{');
      if (locale === 'zh-CN') expect(text, kind).toBe(entry.nextStep);
    }
  }
  expect(gaps).toEqual([]);
});

describe('event kinds registered by extensions', () => {
  const event = (kind: string, detail: Record<string, unknown>): EventView => ({
    id: 'evt-1',
    kind,
    severity: 'warn',
    occurredAt: '2026-10-30T00:00:00.000Z',
    agentGroupId: null,
    sessionId: null,
    taskId: null,
    causationId: null,
    summary: '',
    detail: { kind, ...detail },
  });

  it('gives weather its board lifecycle from its own registration, owned by the extension', () => {
    expect(builtInHostRegistrations.eventKinds.filter((entry) => entry.extensionId === 'weather-alerts')).toHaveLength(
      WEATHER_EVENT_KINDS.length,
    );
    for (const kind of ['weather.source-degraded', 'weather.source-recovered', 'weather.budget-warning']) {
      expect(kind in RECOVERY_REGISTRY, kind).toBe(false);
      expect(getRecoveryEntry(kind)?.owner, kind).toBe('weather-alerts');
    }
    expect(getRecoveryEntry('weather.source-degraded')).toMatchObject({
      recoveredBy: { kind: 'weather.source-recovered', dims: [{ detail: 'source' }] },
      expireAfterDays: 7,
    });
    expect(getRecoveryEntry('weather.source-recovered')).toMatchObject({ resolvedReceipt: true, expireAfterDays: 1 });
  });

  it('builds the issue signature from the registered detail fields', () => {
    const degraded = issueSignature(event('weather.source-degraded', { source: 'qweather' }));
    expect(degraded).toBe(issueSignature(event('weather.source-degraded', { source: 'qweather', failures: 9 })));
    expect(degraded).not.toBe(issueSignature(event('weather.source-degraded', { source: 'open-meteo' })));
    const budget = (month: string) =>
      issueSignature(event('weather.budget-warning', { account: 'main', month, used: 1 }));
    expect(budget('2026-10')).not.toBe(budget('2026-11'));
  });

  it('refuses a kind the shared catalog does not declare, or one the core tables already own', () => {
    const recovery = { expireAfterDays: 1, nextStep: 'x' };
    try {
      expect(() =>
        installRegisteredEventKinds([
          { extensionId: 'demo', kind: { kind: 'demo.thing', description: 'x', recovery } },
        ]),
      ).toThrow(/does not declare/);
      expect(() =>
        installRegisteredEventKinds([
          { extensionId: 'demo', kind: { kind: 'container.killed', description: 'x', recovery } },
        ]),
      ).toThrow(/already own/);
      expect(() =>
        installRegisteredEventKinds([
          { extensionId: 'demo', kind: { kind: 'container.spawned', description: 'x', successOnly: true } },
        ]),
      ).toThrow(/already own/);
      expect(() =>
        installRegisteredEventKinds([
          { extensionId: 'demo', kind: { kind: 'weather.source-degraded', description: 'x' } },
        ]),
      ).toThrow(/neither or both/);
      expect(() =>
        installRegisteredEventKinds([
          {
            extensionId: 'demo',
            kind: { kind: 'weather.source-degraded', description: 'x', recovery, successOnly: true },
          },
        ]),
      ).toThrow(/neither or both/);
    } finally {
      installRegisteredEventKinds(builtInHostRegistrations.eventKinds);
    }
  });

  it('keeps feature kinds out of the core tables and gives each to the extension that records it', () => {
    const owners: Record<string, string> = {
      'nmem.cli-repair-failed': 'nmem',
      'nmem.cli-repaired': 'nmem',
      'word-daily.target-unavailable': 'word-daily',
      'weather.wechat-mirror-failed': 'weather-alerts',
      'weather.wechat-mirror-queued': 'weather-alerts',
      'word-daily.queued': 'word-daily',
      'backup.stale': 'backup-freshness',
      'email.fetch-stale': 'email',
      'feed.score-write-failed': 'feeds',
      'x-auth.session-expired': 'x-browser',
      'self-mod.install-failed': 'self-mod',
      'observability.accept-probe-failed': 'host-self-probe',
      'chronicle.apply-failed': 'chronicle',
      'chronicle.applied': 'chronicle',
      'chronicle.finding-case-stalled': 'chronicle',
    };
    for (const [kind, extensionId] of Object.entries(owners)) {
      expect(kind in RECOVERY_REGISTRY || SUCCESS_ONLY_KINDS.has(kind), kind).toBe(false);
      const registration = builtInHostRegistrations.eventKinds.find((entry) => entry.kind.kind === kind);
      expect(registration?.extensionId, kind).toBe(extensionId);
    }
    expect('chronicle.dispatch-malformed' in RECOVERY_REGISTRY).toBe(true);
  });

  it('keeps the board owner a registration names, for recovery and success-only kinds', () => {
    expect(getRecoveryEntry('chronicle.apply-failed')?.owner).toBe('chronicle-host');
    expect(getRecoveryEntry('backup.stale')?.owner).toBe('backup-freshness');
    expect(isSuccessOnlyKind('chronicle.applied')).toBe(true);
    expect(getRecoveryEntry('chronicle.applied')).toBeUndefined();
    expect(successOnlyOwner('chronicle.applied')).toBe('chronicle-host');
    expect(successOnlyOwner('word-daily.queued')).toBe('word-daily');
    expect(successOnlyOwner('container.spawned')).toBe(SUCCESS_ONLY_OWNERS['container.spawned']);
    expect(successOnlyOwner('backup.stale')).toBeNull();
  });

  it('builds signatures from detail fields with an empty fallback', () => {
    const stalled = (reason: unknown) => issueSignature(event('chronicle.finding-case-stalled', { reason }));
    expect(stalled('  ')).toBe(stalled(undefined));
    expect(stalled(undefined)).toContain('unknown');
    expect(stalled('review-backlog')).not.toBe(stalled(undefined));
  });
});
