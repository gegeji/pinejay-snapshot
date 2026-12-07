import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { builtInHostRegistrations } from '../../core/extension-runtime/built-in-registrations.js';
import { installRegisteredEventKinds, isSuccessOnlyKind } from '../../core/runtime-board/recovery-registry.js';
import {
  ALL_KINDS,
  EVIDENCE_CONTRACTS,
  UNEXPECTED_ERROR_KINDS,
  getEvidenceContract,
  type EvidenceContract,
} from '../contracts/shared/runtime-event-kinds.js';

const HOST_PATH = path.resolve('src/shared/contracts/shared/runtime-event-kinds.ts');
const SOURCE = fs.readFileSync(HOST_PATH, 'utf8');
const UNION_END_MARKER = '\nexport type RuntimeEventKind';

function detailBlockFor(kind: string): string {
  const marker = `kind: '${kind}'`;
  const startIdx = SOURCE.indexOf(marker);
  if (startIdx === -1) throw new Error(`${kind} not found in runtime-event-kinds.ts`);
  const unionEndIdx = SOURCE.indexOf(UNION_END_MARKER);
  const rest = SOURCE.slice(startIdx, unionEndIdx === -1 ? undefined : unionEndIdx);
  const nextMember = rest.indexOf('\n  | {', 1);
  return nextMember === -1 ? rest : rest.slice(0, nextMember);
}

installRegisteredEventKinds(builtInHostRegistrations.eventKinds);

describe('evidence-registry exhaustiveness', () => {
  const warnErrorCapable = ALL_KINDS.filter((kind) => !isSuccessOnlyKind(kind));

  it('every warn/error-capable kind is registered or declared an unexpected-error carrier, never both', () => {
    const unclassified = warnErrorCapable.filter(
      (kind) => !getEvidenceContract(kind) && !UNEXPECTED_ERROR_KINDS.has(kind),
    );
    expect(unclassified).toEqual([]);

    const both = warnErrorCapable.filter((kind) => getEvidenceContract(kind) && UNEXPECTED_ERROR_KINDS.has(kind));
    expect(both).toEqual([]);
  });

  it('a success-only kind never also appears in EVIDENCE_CONTRACTS or UNEXPECTED_ERROR_KINDS', () => {
    for (const kind of ALL_KINDS.filter(isSuccessOnlyKind)) {
      expect(getEvidenceContract(kind), `${kind} is success-only but has an EVIDENCE_CONTRACTS entry`).toBeUndefined();
      expect(
        (UNEXPECTED_ERROR_KINDS as ReadonlySet<string>).has(kind),
        `${kind} is success-only but is in UNEXPECTED_ERROR_KINDS`,
      ).toBe(false);
    }
  });

  it('every EVIDENCE_CONTRACTS entry declares (a) error and (b) context, non-empty', () => {
    for (const [kind, entry] of Object.entries(EVIDENCE_CONTRACTS)) {
      expect(entry.error.length, `${kind}.error`).toBeGreaterThan(0);
      expect(entry.context.length, `${kind}.context`).toBeGreaterThan(0);
      for (const field of entry.error) expect(field.trim().length, `${kind}.error field name`).toBeGreaterThan(0);
      for (const field of entry.context) expect(field.trim().length, `${kind}.context field name`).toBeGreaterThan(0);
    }
  });

  it('every EVIDENCE_CONTRACTS entry declares (c) magnitude OR a magnitudeNote explaining why not', () => {
    for (const [kind, entry] of Object.entries(EVIDENCE_CONTRACTS)) {
      const hasMagnitude = entry.magnitude.length > 0;
      const hasNote = (entry.magnitudeNote ?? '').trim().length > 0;
      expect(hasMagnitude || hasNote, `${kind} declares neither a magnitude field nor a magnitudeNote`).toBe(true);
      if (!hasMagnitude) {
        expect((entry.magnitudeNote ?? '').trim().length, `${kind}.magnitudeNote`).toBeGreaterThan(10);
      }
    }
  });
});

describe('UNEXPECTED_ERROR_KINDS carriers still declare a raw error field', () => {
  it('each exempt kind’s detail block declares an `error` field', () => {
    for (const kind of UNEXPECTED_ERROR_KINDS) {
      const block = detailBlockFor(kind);
      expect(/\berror:\s*string/.test(block), `${kind} detail block has no \`error: string\` field`).toBe(true);
    }
  });
});

describe('evidence field names exist on their kind’s own detail block', () => {
  function fieldNames(entry: EvidenceContract): string[] {
    return [...entry.error, ...entry.context, ...entry.magnitude];
  }

  it('every declared field name is a property in the kind’s detail block', () => {
    const problems: string[] = [];
    for (const [kind, entry] of Object.entries(EVIDENCE_CONTRACTS)) {
      const block = detailBlockFor(kind);
      for (const field of fieldNames(entry)) {
        const propPattern = new RegExp(`\\b${field}\\??:`);
        if (!propPattern.test(block)) problems.push(`${kind}.${field}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
