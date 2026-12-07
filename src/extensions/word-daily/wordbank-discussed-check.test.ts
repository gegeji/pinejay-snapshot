import { describe, expect, it } from 'vitest';

import {
  checkDiscussed,
  checkEvidence,
  EVIDENCE_WITHOUT_PHRASE,
  DISCUSSED_CHECK_BATCH,
  EVIDENCE_TOO_SHORT,
  type DiscussedCheckItem,
} from './wordbank-discussed-check.js';

describe('the evidence of a yes', () => {
  it('is recognised when the model drops bold or code marks, or writes quotes, apostrophes and dashes another way', () => {
    const reply =
      '[assistant message 1 after the question]\n**Miss the boat** means to lose a chance — it isn’t about a real `boat`.';
    expect(checkEvidence("Miss the boat means to lose a chance - it isn't about a real boat.", reply)).toBe('ok');
    expect(checkEvidence('“Miss the boat means to lose a chance — it isn’t about a real boat.”', reply)).toBe('ok');
    const japanese = '「**気が気でない**」は、心配で落ち着かないという意味です。';
    expect(checkEvidence('「気が気でない」は、心配で落ち着かないという意味です。', japanese)).toBe('ok');
    expect(checkEvidence('気が気でない」は、心配で落ち着かない', `${japanese}\u3000`)).toBe('ok');
  });

  it('refuses a few words, even when they are in the material', () => {
    const reply = '"a far cry from" means very different from; it is a little informal.';
    expect(checkEvidence('a far', reply)).toBe('too-short');
    expect(checkEvidence('"a far cry from"', reply)).toBe('too-short');
    expect(checkEvidence('気が気でない', '「気が気でない」は心配で落ち着かないという意味です。')).toBe('too-short');
    expect(checkEvidence('', reply)).toBe('not-in-material');
  });

  it('refuses a long phrase quoted alone, and takes it with a sentence that explains it', () => {
    const phrase = 'a slump in the property market';
    const reply = `**A slump in the property market** means a sharp, lasting fall in house prices and sales.`;
    const forms = [phrase, 'slump in the property market'];
    expect([...phrase].length).toBeGreaterThan(15);
    expect(checkEvidence('A slump in the property market', reply, forms)).toBe('too-short');
    expect(checkEvidence('“A slump in the property market.”', reply, forms)).toBe('too-short');
    expect(
      checkEvidence(
        'A slump in the property market means a sharp, lasting fall in house prices and sales.',
        reply,
        forms,
      ),
    ).toBe('ok');
  });

  it('takes a short Japanese explanation of a phrase', () => {
    const reply = '[assistant message 2 after the question]\n「**気が気でない**」は坐立不安の意味。';
    expect(checkEvidence('「気が気でない」は坐立不安の意味。', reply, ['気が気でない'])).toBe('ok');
    expect(checkEvidence('「気が気でない」', reply, ['気が気でない'])).toBe('too-short');
  });

  it('refuses a sentence of the material that does not name the phrase', () => {
    const twoPhase = '2PC 的核心不是“两轮网络请求”，而是两层持久化承诺：协调者和参与者各自先写下决定。';
    expect(checkEvidence('2PC 的核心不是“两轮网络请求”，而是两层持久化承诺：', twoPhase, ['points of no return'])).toBe(
      'no-phrase',
    );
    const translated = '‘有话可以讲清楚’对上‘无需问答’，两人的立场在这里正面相撞。';
    expect(checkEvidence(translated, translated, ['話せばわかる'])).toBe('no-phrase');
    const shared = '这段把问题从‘怎样保证消息只来一次’改写成‘重复来了也不出错’。';
    expect(checkEvidence(shared, shared, ['duplicate its side effects'])).toBe('no-phrase');
    expect(checkEvidence(shared, shared, ['make the message processing idempotent'])).toBe('no-phrase');
  });

  it('takes a sentence that names the phrase, also in the form found in the source', () => {
    const laugh = '‘嗤う’不是普通的‘笑’，而是带有‘认为荒谬而嗤笑’的意思。';
    expect(checkEvidence(laugh, `**${laugh}**`, ['嗤う'])).toBe('ok');
    const fidget = '「気が気でない」は坐立不安の意味。';
    expect(checkEvidence(fidget, fidget, ['気が気でない'])).toBe('ok');
    const inflected = 'Here "missed the boat" means the chance has already gone, not a real boat.';
    expect(checkEvidence(inflected, inflected, ['miss the boat', 'missed the boat'])).toBe('ok');
    expect(checkEvidence(inflected, inflected, ['miss the boat'])).toBe('ok');
    expect(checkEvidence(inflected.toUpperCase(), inflected.toUpperCase(), ['missed the boat'])).toBe('ok');
  });

  it('takes an explanation that writes the phrase in another form', () => {
    const farCry = 'The reporter says the new plan is a far cry from the old one: far from being like it.';
    expect(checkEvidence(farCry, farCry, ['be a far cry from'])).toBe('ok');
    const shortForm = 'Here "a far cry" stresses how different the two plans are, a little informally.';
    expect(checkEvidence(shortForm, shortForm, ['be a far cry from'])).toBe('ok');
    const conjugated = '「気が気でなかった」は過去形で、ずっと心配で落ち着かなかったという意味です。';
    expect(checkEvidence(conjugated, conjugated, ['気が気でない'])).toBe('ok');
    const past = 'He missed the boat on cheap housing: the chance had gone before he acted.';
    expect(checkEvidence(past, past, ['miss the boat'])).toBe('ok');
  });

  it('still judges the phrase quoted alone too short, in another form too', () => {
    expect(checkEvidence('is a far cry from', 'It is a far cry from.', ['be a far cry from'])).toBe('too-short');
    expect(
      checkEvidence('A slump in the property market', 'A slump in the property market.', [
        'a slump in the property market',
      ]),
    ).toBe('too-short');
  });

  it('accepts compact glosses and requires an actual gloss beside a headword', () => {
    const gloss = 'in a pinch：应急、救急';
    expect(checkEvidence(gloss, gloss, ['in a pinch'])).toBe('ok');
    expect(checkEvidence('cue — 提示', 'cue — 提示', ['cue'])).toBe('ok');
    expect(checkEvidence('owe：欠款', 'owe：欠款', ['owe'])).toBe('ok');
    expect(checkEvidence('owe：欠', 'owe：欠', ['owe'])).toBe('too-short');
    const definition = '**Buffer Pool（缓冲池）**\nA set of buffers held for reuse.';
    expect(checkEvidence(definition, definition, ['Buffer Pool'])).toBe('ok');
    expect(checkEvidence('Buffer Pool', definition, ['Buffer Pool'])).toBe('too-short');
  });

  it('reads the short definition after a numbered or labelled headword', () => {
    for (const gloss of ['1. owe：欠款', '词组 owe：欠款', '词组：owe：欠款', '(1) owe：欠款', '（1）owe：欠款']) {
      expect(checkEvidence(gloss, gloss, ['owe'])).toBe('ok');
    }
    for (const quotation of ['原句：owe', 'owe：欠', '词组 owe：欠']) {
      expect(checkEvidence(quotation, quotation, ['owe'])).toBe('too-short');
    }
  });

  it('accepts a whole short word and a single kanji but rejects a word embedded in another', () => {
    const english = 'Here hum refers to making a low continuous sound.';
    expect(checkEvidence(english, english, ['hum'])).toBe('ok');
    const japanese = '「灯」は明かりを表します。';
    expect(checkEvidence(japanese, japanese, ['灯'])).toBe('ok');
    const other = 'The summary described a humid and windless afternoon.';
    expect(checkEvidence(other, other, ['hum'])).toBe('no-phrase');
  });

  it('refuses a long phrase named only by its tail, or quoted repeatedly without explanation', () => {
    const tail = 'The sign warned cyclists about fast traffic on the bridge.';
    expect(checkEvidence(tail, tail, ['lanes of fast traffic'])).toBe('no-phrase');
    const forms = ['clear the decks', 'cleared the decks'];
    const repeat = 'Clear the decks / cleared the decks / clear the decks!';
    expect(checkEvidence(repeat, repeat, forms)).toBe('too-short');
    const past = '仕方がなかった';
    expect(checkEvidence(past, past, ['仕方がない'])).toBe('too-short');
    expect(checkEvidence(past + ' / ' + past, past + ' / ' + past, ['仕方がない'])).toBe('too-short');
  });

  it('refuses a definition stitched across a gap in the supplied material', () => {
    const evidence = 'Buffer Pool: a set of buffers held for reuse.';
    for (const marker of ['[…]', '[assistant message 2 after the question]']) {
      const reply = `Buffer Pool:\n${marker}\na set of buffers held for reuse.`;
      expect(checkEvidence(evidence, reply, ['Buffer Pool'])).toBe('not-in-material');
    }
  });

  it('still refuses a sentence the model wrote itself', () => {
    expect(
      checkEvidence('"a far cry from" is explained as an idiom here.', '"a far cry from" means very different.'),
    ).toBe('not-in-material');
  });
});

describe('model calls of the discussion check', () => {
  const explanation = 'Here "phrase N" means something particular in this sentence.';
  const items: DiscussedCheckItem[] = Array.from({ length: 30 }, (_, n) => ({
    expression: `phrase ${n}`,
    question: `What does phrase ${n} mean?`,
    reply: explanation.replace('N', String(n)),
    picked: 'paragraphs',
  }));

  function models(failOnCall: number | null = null) {
    const calls: number[] = [];
    return {
      calls,
      api: {
        async structuredTurn(_group: string, request: { prompt: string }) {
          const indexes = [...request.prompt.matchAll(/<item index="(\d+)">\n<phrase>phrase (\d+)<\/phrase>/g)];
          calls.push(indexes.length);
          if (failOnCall === calls.length) throw new Error('timed out');
          return {
            items: indexes.map(([, index, n]) => ({
              index: Number(index),
              discussed: Number(n) % 2 === 0,
              evidence: Number(n) % 2 === 0 ? explanation.replace('N', n!) : '',
              reason: Number(n) % 2 === 0 ? '' : '没讲',
            })),
          };
        },
      },
    };
  }

  it(`sends ${DISCUSSED_CHECK_BATCH} phrases per call and keeps the verdicts in order`, async () => {
    const { calls, api } = models();
    const result = await checkDiscussed(api as never, 'soul_agent', items);
    expect(calls).toEqual([8, 8, 8, 6]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.verdicts).toHaveLength(30);
    expect(result.verdicts.map((verdict) => verdict.discussed)).toEqual(items.map((_item, n) => n % 2 === 0));
  });

  it('refuses everything when one call fails, and spends no further call', async () => {
    const { calls, api } = models(3);
    const result = await checkDiscussed(api as never, 'soul_agent', items);
    expect(result).toEqual({ ok: false, detail: 'timed out' });
    expect(calls).toEqual([8, 8, 8]);
  });

  it('asks for a headword and its adjoining definition as a single quotation and accepts both lines', async () => {
    const reply = '**Buffer Pool**\nThis term means a set of buffers held for reuse.';
    const api = {
      async structuredTurn(_group: string, request: { prompt: string }) {
        expect(request.prompt).toContain('quote the heading and that definition together');
        return { items: [{ index: 0, discussed: true, evidence: reply, reason: '' }] };
      },
    };
    const result = await checkDiscussed(api as never, 'soul_agent', [
      { expression: 'buffer pool', question: 'How is this term used?', reply, picked: 'paragraphs' },
    ]);
    expect(result).toEqual({
      ok: true,
      verdicts: [{ discussed: true, evidence: 'Buffer Pool This term means a set of buffers held for reuse.' }],
    });
  });

  it('turns a yes with a few words of evidence into a no, saying why', async () => {
    const api = {
      async structuredTurn() {
        return { items: [{ index: 0, discussed: true, evidence: 'phrase 0', reason: '' }] };
      },
    };
    const result = await checkDiscussed(api as never, 'soul_agent', items.slice(0, 1));
    expect(result).toEqual({ ok: true, verdicts: [{ discussed: false, reason: EVIDENCE_TOO_SHORT }] });
  });
});

describe('a yes whose evidence does not name the phrase', () => {
  it('is turned into a no, saying why', async () => {
    const api = {
      async structuredTurn() {
        return {
          items: [
            { index: 0, discussed: true, evidence: '这段把问题从‘怎样保证消息只来一次’改写成别的问题。', reason: '' },
          ],
        };
      },
    };
    const result = await checkDiscussed(api as never, 'soul_agent', [
      {
        expression: 'duplicate its side effects',
        question: 'What does this passage say?',
        reply: '这段把问题从‘怎样保证消息只来一次’改写成别的问题。',
        picked: 'paragraphs',
      },
    ]);
    expect(result).toEqual({ ok: true, verdicts: [{ discussed: false, reason: EVIDENCE_WITHOUT_PHRASE }] });
  });
});
