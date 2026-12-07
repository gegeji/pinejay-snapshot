import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import os from 'os';
import {
  appendInSectionAtInLock,
  appendToAutoSection,
  appendToManualSubsection,
  atomicReplace,
  manualSubsectionForScope,
  readAllSectionsInLock,
  readSection,
  removeLineFromSection,
  removeLineFromSectionAtInLock,
  withCurationLock,
} from './curation-rules-io.js';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-'));
  fs.writeFileSync(
    path.join(tmp, 'curation_rules.md'),
    `# CR\n\n## 手写规则\n- A\n\n## 反馈自动追加\n\n## Hermes 综合归档\n`,
  );
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('curation-rules-io', () => {
  it('appendToAutoSection appends a line under ## 反馈自动追加', async () => {
    await appendToAutoSection(path.join(tmp, 'curation_rules.md'), '- 丢弃: X <!-- fb=abc -->');
    const txt = fs.readFileSync(path.join(tmp, 'curation_rules.md'), 'utf-8');
    expect(txt).toMatch(/## 反馈自动追加[^#]*- 丢弃: X <!-- fb=abc -->/s);
  });

  it('readSection returns only that section body', async () => {
    const body = await readSection(path.join(tmp, 'curation_rules.md'), '手写规则');
    expect(body).toContain('- A');
    expect(body).not.toContain('反馈自动追加');
  });

  it('atomicReplace creates backup', async () => {
    await atomicReplace(path.join(tmp, 'curation_rules.md'), 'NEW');
    expect(fs.readFileSync(path.join(tmp, 'curation_rules.md'), 'utf-8')).toBe('NEW');
    const bakDir = path.join(tmp, '.curation_rules.bak');
    expect(fs.readdirSync(bakDir).length).toBe(1);
  });

  it('appendToAutoSection serializes two concurrent callers (no lost writes)', async () => {
    const file = path.join(tmp, 'curation_rules.md');
    await Promise.all([
      appendToAutoSection(file, '- 丢弃: X <!-- fb=aaa -->'),
      appendToAutoSection(file, '- 丢弃: Y <!-- fb=bbb -->'),
    ]);
    const txt = fs.readFileSync(file, 'utf-8');
    expect(txt).toContain('fb=aaa');
    expect(txt).toContain('fb=bbb');
  });
});

describe('curation-rules-io extensions', () => {
  function withSeed(content: string): string {
    const file = path.join(tmp, 'curation_rules.md');
    fs.writeFileSync(file, content);
    return file;
  }

  it('manualSubsectionForScope maps known scopes and falls back to 全局规则', () => {
    expect(manualSubsectionForScope('global')).toBe('### 全局规则');
    expect(manualSubsectionForScope('AI')).toBe('### AI 频道专项');
    expect(manualSubsectionForScope('Email')).toBe('### Email 摘要专项');
    expect(manualSubsectionForScope(null)).toBe('### 全局规则');
    expect(manualSubsectionForScope('bogus')).toBe('### 全局规则');
  });

  it('a legacy archive section anywhere in a hand-edited file survives every live-section write byte-for-byte', async () => {
    const archive =
      '## Hermes 综合归档\n\n<!-- 写者: hermes -->\n\n### 已归档来源规则\n- old <!-- src=feed_intel fb=gone --> <!-- archived_by=hermes reason="stale" -->\n- 手动写进来的一行\n\n';
    const file = withSeed(
      `# CR\n\n## 手写规则\n\n### 全局规则\n- A\n\n### Email 摘要专项\n- E\n\n${archive}## 反馈自动追加\n- drop me <!-- src=feed_intel fb=drop -->\n`,
    );

    await appendToAutoSection(file, '- new auto <!-- src=feed_intel fb=new -->');
    expect(await removeLineFromSection(file, '反馈自动追加', 'fb-drop')).toBe(
      '- drop me <!-- src=feed_intel fb=drop -->',
    );
    await appendToManualSubsection(file, '### Email 摘要专项', '- promoted <!-- promoted_by=hermes -->');

    const after = fs.readFileSync(file, 'utf-8');
    expect(after).toContain(archive);
    const manual = await readSection(file, '手写规则');
    const auto = await readSection(file, '反馈自动追加');
    expect(manual).toContain('- promoted <!-- promoted_by=hermes -->');
    expect(auto).toContain('- new auto <!-- src=feed_intel fb=new -->');
    expect(auto).not.toContain('drop me');
    for (const body of [manual, auto]) {
      expect(body).not.toContain('已归档来源规则');
      expect(body).not.toContain('手动写进来的一行');
    }
  });

  it('removeLineFromSection removes the matching fb=<short> line and returns it', async () => {
    const file = withSeed(
      `# CR\n\n## 手写规则\n\n## 反馈自动追加\n- one <!-- fb=aaa -->\n- two <!-- fb=bbb -->\n- three <!-- fb=ccc -->\n\n## Hermes 综合归档\n`,
    );
    const removed = await removeLineFromSection(file, '反馈自动追加', 'fb-bbb');
    expect(removed).toBe('- two <!-- fb=bbb -->');

    const after = fs.readFileSync(file, 'utf-8');
    expect(after).toContain('fb=aaa');
    expect(after).not.toContain('fb=bbb');
    expect(after).toContain('fb=ccc');
  });

  it('removeLineFromSection accepts both fb-<short> and bare <short>', async () => {
    const file = withSeed(`# CR\n\n## 手写规则\n\n## 反馈自动追加\n- only <!-- fb=zzz -->\n\n## Hermes 综合归档\n`);
    const removed = await removeLineFromSection(file, '反馈自动追加', 'zzz');
    expect(removed).toBe('- only <!-- fb=zzz -->');
  });

  it('removeLineFromSection returns null when no match (file untouched)', async () => {
    const file = withSeed(`# CR\n\n## 手写规则\n\n## 反馈自动追加\n- only <!-- fb=zzz -->\n\n## Hermes 综合归档\n`);
    const before = fs.readFileSync(file, 'utf-8');
    const result = await removeLineFromSection(file, '反馈自动追加', 'fb-nope');
    expect(result).toBeNull();
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });

  it('removeLineFromSection avoids prefix collisions on the fb id', async () => {
    const file = withSeed(
      `# CR\n\n## 手写规则\n\n## 反馈自动追加\n- a <!-- fb=existing-no-id -->\n- b <!-- fb=existing -->\n\n## Hermes 综合归档\n`,
    );
    const removed = await removeLineFromSection(file, '反馈自动追加', 'fb-existing');
    expect(removed).toBe('- b <!-- fb=existing -->');
    const after = fs.readFileSync(file, 'utf-8');
    expect(after).toContain('fb=existing-no-id');
  });

  it('appendToManualSubsection inserts under the requested ### subsection', async () => {
    const file = withSeed(
      `# CR\n\n## 手写规则\n\n### 全局规则\n- A\n\n### Email 摘要专项\n- E\n\n## 反馈自动追加\n\n## Hermes 综合归档\n`,
    );
    await appendToManualSubsection(file, '### Email 摘要专项', '- new email rule <!-- promoted_by=hermes -->');
    const after = fs.readFileSync(file, 'utf-8');
    const emailIdx = after.indexOf('### Email 摘要专项');
    const autoIdx = after.indexOf('## 反馈自动追加');
    const emailBlock = after.slice(emailIdx, autoIdx);
    expect(emailBlock).toContain('- E');
    expect(emailBlock).toContain('- new email rule <!-- promoted_by=hermes -->');
    const globalIdx = after.indexOf('### 全局规则');
    expect(after.slice(globalIdx, emailIdx)).toContain('- A');
    expect(after.slice(globalIdx, emailIdx)).not.toContain('new email rule');
  });

  it('appendToManualSubsection keeps the last subsection bounded by its parent section', async () => {
    const file = withSeed(
      `# CR\n\n## 手写规则\n\n### 全局规则\n- A\n\n### Email 摘要专项\n- E\n\n## 反馈自动追加\n\n## Hermes 综合归档\n\n### 已归档来源规则\n- old\n`,
    );
    await appendToManualSubsection(file, '### Email 摘要专项', '- new email rule <!-- promoted_by=hermes -->');
    const after = fs.readFileSync(file, 'utf-8');
    const manual = after.slice(after.indexOf('## 手写规则'), after.indexOf('## 反馈自动追加'));
    expect(manual).toContain('- new email rule <!-- promoted_by=hermes -->');
    expect(after.slice(after.indexOf('## Hermes 综合归档'))).not.toContain('new email rule');
  });

  it('appendToManualSubsection falls back when the subsection is missing', async () => {
    const file = withSeed(`# CR\n\n## 手写规则\n\n### 全局规则\n- A\n\n## 反馈自动追加\n\n## Hermes 综合归档\n`);
    await appendToManualSubsection(file, '### Email 摘要专项', '- orphan rule <!-- promoted -->');
    const after = fs.readFileSync(file, 'utf-8');
    expect(after).toContain('- orphan rule');
    expect(after).toContain('promotion-fallback');
  });
});

describe('withCurationLock + InLock primitives (H-2)', () => {
  function withSeed(content: string): string {
    const file = path.join(tmp, 'curation_rules.md');
    fs.writeFileSync(file, content);
    return file;
  }

  it('withCurationLock serializes two compound read-modify-write blocks against the same file', async () => {
    const file = withSeed(`# CR\n\n## 手写规则\n\n## 反馈自动追加\n\n## Hermes 综合归档\n`);

    async function compound(id: string): Promise<void> {
      await withCurationLock(file, async () => {
        const sections = await readAllSectionsInLock(file, ['反馈自动追加']);
        const before = sections['反馈自动追加'].split('\n').filter((l) => l.trim().startsWith('-')).length;
        await new Promise<void>((r) => setImmediate(r));
        await appendInSectionAtInLock(file, '反馈自动追加', `- ${id} <!-- observed=${before} fb=${id} -->`);
      });
    }

    await Promise.all([compound('a'), compound('b')]);

    const final = fs.readFileSync(file, 'utf-8');
    const autoSlice = final.slice(final.indexOf('## 反馈自动追加'), final.indexOf('## Hermes 综合归档'));
    const bulletLines = autoSlice.split('\n').filter((l) => l.trim().startsWith('-'));
    expect(bulletLines).toHaveLength(2);
    const observedCounts = bulletLines
      .map((l) => {
        const m = l.match(/observed=(\d+)/);
        return m ? Number(m[1]) : NaN;
      })
      .sort((x, y) => x - y);
    expect(observedCounts).toEqual([0, 1]);
  });

  it('record_feedback-shape: concurrent read-dedup-append for the SAME rule_text appends ONE line, not two', async () => {
    const file = withSeed(`# CR\n\n## 手写规则\n\n## 反馈自动追加\n\n## Hermes 综合归档\n`);
    const rule = 'drop noisy newsletter Z';
    const normalize = (s: string) => s.replace(/\s+/g, '').toLowerCase();

    async function dedupAppend(id: string): Promise<void> {
      await withCurationLock(file, async () => {
        const sections = await readAllSectionsInLock(file, ['手写规则', '反馈自动追加', 'Hermes 综合归档']);
        const allLines = [sections['手写规则'], sections['反馈自动追加'], sections['Hermes 综合归档']]
          .flatMap((body) => body.split('\n'))
          .filter((l) => l.trim().startsWith('-'));
        const dup = allLines.some(
          (l) => normalize(l.replace(/<!--.*?-->/g, '').replace(/^-\s*/, '')) === normalize(rule),
        );
        await new Promise<void>((r) => setImmediate(r));
        if (!dup) {
          await appendInSectionAtInLock(file, '反馈自动追加', `- ${rule} <!-- src=feed_intel fb=${id} -->`);
        }
      });
    }

    await Promise.all([dedupAppend('caller-a'), dedupAppend('caller-b')]);

    const final = fs.readFileSync(file, 'utf-8');
    const autoSlice = final.slice(final.indexOf('## 反馈自动追加'), final.indexOf('## Hermes 综合归档'));
    const matches = autoSlice.match(new RegExp(rule, 'g')) || [];
    expect(matches).toHaveLength(1);
  });

  it('removeLineFromSectionAtInLock + appendInSectionAtInLock execute atomically against a parallel reader', async () => {
    const file = withSeed(
      `# CR\n\n## 手写规则\n\n### 全局规则\n\n## 反馈自动追加\n- target <!-- fb=tgt -->\n\n## Hermes 综合归档\n`,
    );

    let observedMissingBoth = false;
    let observedAtLeastOnce = false;
    const reader = (async () => {
      for (let i = 0; i < 50; i++) {
        await withCurationLock(file, async () => {
          const sections = await readAllSectionsInLock(file, ['手写规则', '反馈自动追加']);
          const inAuto = sections['反馈自动追加'].includes('fb=tgt');
          const inManual = sections['手写规则'].includes('promoted_by=hermes');
          if (inAuto || inManual) observedAtLeastOnce = true;
          if (!inAuto && !inManual && observedAtLeastOnce) {
            observedMissingBoth = true;
          }
        });
        await new Promise<void>((r) => setImmediate(r));
      }
    })();

    const writer = withCurationLock(file, async () => {
      const removed = await removeLineFromSectionAtInLock(file, '反馈自动追加', 'fb-tgt');
      expect(removed).not.toBeNull();
      await new Promise<void>((r) => setImmediate(r));
      await appendInSectionAtInLock(file, '手写规则', '- target <!-- promoted_by=hermes from=fb-tgt -->');
    });

    await Promise.all([reader, writer]);
    expect(observedMissingBoth).toBe(false);
  });
});

describe('atomicReplace fsync ordering (H-2 sub-finding 2)', () => {
  it('calls fh.sync() on the tmp file BEFORE rename()', async () => {
    const file = path.join(tmp, 'curation_rules.md');
    fs.writeFileSync(file, 'seed');

    const events: string[] = [];

    const realOpen = fsPromises.open;
    const openSpy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      const realSync = handle.sync.bind(handle);
      handle.sync = async () => {
        events.push(`sync:${String(args[0])}`);
        return realSync();
      };
      return handle;
    });

    const realRename = fsPromises.rename;
    const renameSpy = vi
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (...args: Parameters<typeof realRename>) => {
        events.push(`rename:${String(args[0])}->${String(args[1])}`);
        return realRename(...args);
      });

    try {
      await atomicReplace(file, 'new contents');
    } finally {
      openSpy.mockRestore();
      renameSpy.mockRestore();
    }

    const tmpSync = events.findIndex((e) => e.startsWith('sync:') && e.includes('.tmp'));
    expect(tmpSync).toBeGreaterThanOrEqual(0);

    const renameIdx = events.findIndex((e) => e.startsWith('rename:'));
    expect(renameIdx).toBeGreaterThanOrEqual(0);

    expect(tmpSync).toBeLessThan(renameIdx);

    expect(fs.readFileSync(file, 'utf-8')).toBe('new contents');
  });
});
