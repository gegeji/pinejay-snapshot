import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { ALL_KINDS } from '../contracts/shared/runtime-event-kinds.js';

const RESERVED: Record<string, string> = {
  'schedule.recurrence-compute-failed':
    'nextCronRun failures currently surface as a thrown error and a log line; no runtime event is recorded.',
  'self-mod.install-failed':
    'The self-mod install path reports failure through its approval reply, not a runtime event.',
  'self-mod.rebuild-failed': 'Same as self-mod.install-failed — the rebuild path has no runtime-event emit.',
  'aggregator.daily-summary':
    'The aggregator emits per-rule candidates; the roll-up summary kind was declared before that producer existed.',
  'agent.review-fork-dispatched':
    'History only: the retrospective dispatcher that recorded it was removed; the board still renders stored rows.',
  'maintenance.skill-gc':
    'History only: the container skill curator that emitted it was retired; the runtime board and web still render stored rows.',
  'widget.started':
    'History only: the Widget service now starts as an extension service and logs its start; the board still renders stored rows.',
  'widget.start-failed':
    'History only: a failed Widget start is recorded as extension.service-start-failed; the board still renders stored rows.',
};

const ROOTS = ['src', 'container/agent-runner/src'];

function collectSources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      collectSources(full, out);
      continue;
    }
    if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue;
    if (entry.name.includes('.test.')) continue;
    if (entry.name === 'runtime-event-kinds.ts') continue;
    if (entry.name === 'recovery-registry.ts') continue;
    if (entry.name.endsWith('event-kinds.ts')) continue;
    if (entry.name === 'notice-copy.ts') continue;
    out.push(full);
  }
  return out;
}

describe('runtime event kinds have producers', () => {
  const sources = ROOTS.flatMap((root) => collectSources(path.join(process.cwd(), root)));
  const corpus = sources.map((file) => fs.readFileSync(file, 'utf8')).join('\n');

  it('every kind is either emitted somewhere or explicitly reserved', () => {
    const unproduced = ALL_KINDS.filter((kind) => !corpus.includes(`'${kind}'`));
    const undocumented = unproduced.filter((kind) => !(kind in RESERVED));
    expect(undocumented).toEqual([]);
  });

  it('reserved kinds are still unproduced — wire one and this reminds you to delist it', () => {
    const nowProduced = Object.keys(RESERVED).filter((kind) => corpus.includes(`'${kind}'`));
    expect(nowProduced).toEqual([]);
  });

  it('RESERVED does not name a kind that was removed from the union', () => {
    const stale = Object.keys(RESERVED).filter((kind) => !(ALL_KINDS as readonly string[]).includes(kind));
    expect(stale).toEqual([]);
  });
});
