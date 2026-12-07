import { describe, expect, it } from 'vitest';

import type { HostModelCapabilities } from '../../shared/contracts/host-capabilities.js';
import { checkCitations, CITATION_CHECK_MODEL } from './citation-check.js';
import type { CitationRow } from './store.js';

function citation(kind: CitationRow['kind'], quoted: string): CitationRow {
  return {
    id: `cit_${kind}`,
    page_id: 'pg',
    number: 1,
    kind,
    title: 't',
    locator: '{}',
    quoted,
    status: 'valid',
    created_by: 'soul_agent',
    created_at: '2026-11-16T00:00:00.000Z',
  };
}

const ARTICLE = citation(
  'library',
  'In July the government obliged, on condition that the majors’ fuel stocks stayed above the high levels of February.',
);

function model(answer: (prompt: string) => unknown): HostModelCapabilities & { prompts: string[]; models: string[] } {
  const prompts: string[] = [];
  const models: string[] = [];
  return {
    prompts,
    models,
    async structuredTurn(_group, request) {
      prompts.push(request.prompt);
      models.push(`${request.runtime ?? 'claude'}:${request.model}:${request.reasoningEffort ?? ''}`);
      return answer(request.prompt);
    },
  };
}

describe('checkCitations', () => {
  it('passes sentences the model finds supported by their saved sources', async () => {
    const fake = model(() => ({ sentences: [{ index: 0, supported: true, missing: '' }] }));
    const result = await checkCitations(fake, 'soul_agent', [
      { text: '政府 7 月放行出口，但要求库存高于 2 月的水平。', citations: [ARTICLE] },
    ]);
    expect(result).toEqual({ ok: true, checked: 1 });
    expect(fake.models).toEqual([`codex:${CITATION_CHECK_MODEL}:low`]);
    expect(CITATION_CHECK_MODEL).toBe('gpt-5.6-terra');
    expect(fake.prompts[0]).toContain('In July the government obliged');
  });

  it('reports a sentence whose number its source does not support', async () => {
    const fake = model(() => ({ sentences: [{ index: 0, supported: false, missing: '原文没有说库存高出三成' }] }));
    const result = await checkCitations(fake, 'soul_agent', [
      { text: '政府 7 月放行出口，但要求库存比 2 月高出三成。', citations: [ARTICLE] },
    ]);
    expect(result).toEqual({
      ok: false,
      reason: 'unsupported',
      problems: [{ sentence: '政府 7 月放行出口，但要求库存比 2 月高出三成。', missing: '原文没有说库存高出三成' }],
    });
  });

  it('reports a sentence whose date its source does not support, among supported ones', async () => {
    const fake = model(() => ({
      sentences: [
        { index: 0, supported: true, missing: '' },
        { index: 1, supported: false, missing: '原文没有 3 月这个时间' },
      ],
    }));
    const result = await checkCitations(fake, 'soul_agent', [
      { text: '政府 7 月放行出口。', citations: [ARTICLE] },
      { text: '政府 3 月放行出口。', citations: [ARTICLE] },
    ]);
    expect(result).toMatchObject({ ok: false, reason: 'unsupported', problems: [{ sentence: '政府 3 月放行出口。' }] });
  });

  it('fails closed when the turn throws, answers malformed or leaves a sentence out', async () => {
    const failed = await checkCitations(
      model(() => {
        throw new Error('timed out');
      }),
      'soul_agent',
      [{ text: '政府 7 月放行出口。', citations: [ARTICLE] }],
    );
    expect(failed).toMatchObject({ ok: false, reason: 'unavailable', detail: 'timed out' });
    expect(
      await checkCitations(
        model(() => ({ verdict: 'fine' })),
        'soul_agent',
        [{ text: 'x', citations: [ARTICLE] }],
      ),
    ).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(
      await checkCitations(
        model(() => ({ sentences: [] })),
        'soul_agent',
        [{ text: 'x', citations: [ARTICLE] }],
      ),
    ).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  it('sends conversation turns as the source and leaves unsourced-only sentences out', async () => {
    const turns = citation(
      'conversation',
      JSON.stringify([{ role: 'assistant', text: '基普贬值后偿债更贵。', timestamp: 'x' }]),
    );
    const fake = model(() => ({ sentences: [{ index: 1, supported: true, missing: '' }] }));
    const result = await checkCitations(fake, 'soul_agent', [
      { text: '这类做法少见。', citations: [citation('unsourced', '讨论时补充的一般知识')] },
      { text: '基普贬值加重了偿债负担。', citations: [turns] },
    ]);
    expect(result).toEqual({ ok: true, checked: 1 });
    expect(fake.prompts[0]).toContain('Assistant: 基普贬值后偿债更贵。');
    expect(fake.prompts[0]).not.toContain('这类做法少见。');
  });
});
