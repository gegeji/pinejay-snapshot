import { describe, expect, it } from 'vitest';

import {
  checkMaterial,
  FALLBACK_MATERIAL,
  MAX_REPLY_MATERIAL,
  mentions,
  WINDOW_MAX_REPLIES,
  type MaterialTurn,
} from './wordbank-check-material.js';

const user = (text: string): MaterialTurn => ({ dir: 'in', text });
const agent = (text: string): MaterialTurn => ({ dir: 'out', text });

describe('the check material', () => {
  it('takes the paragraph about the phrase with one on either side, wherever it is in a long reply', () => {
    const paragraphs = Array.from({ length: 60 }, (_, i) => `Invented paragraph ${i} on the content.`);
    paragraphs[50] = 'Here the text uses "a far cry from", which means far from being like.';
    const material = checkMaterial([user('What does "a far cry from" mean?'), agent(paragraphs.join('\n\n'))], 0, {
      expression: 'a far cry from',
    });
    expect(material.picked).toBe('paragraphs');
    expect(material.reply).toContain('Invented paragraph 49');
    expect(material.reply).toContain('which means far from being like');
    expect(material.reply).toContain('Invented paragraph 51');
    expect(material.reply).not.toContain('Invented paragraph 10 ');
  });

  it('finds inflected and Japanese forms without deciding anything', () => {
    expect(
      mentions('She had missed the boat on housing.', { expression: 'miss the boat', matchedText: 'missed the boat' }),
    ).toBe(true);
    expect(mentions('彼は気が気でなかった。', { expression: '気が気でない' })).toBe(true);
    expect(mentions('An unrelated paragraph.', { expression: 'miss the boat' })).toBe(false);
  });

  it('stops after the reply limit and gives the opening when no paragraph mentions the phrase', () => {
    const turns = [user('What does "hold up" mean?')];
    for (let i = 0; i < WINDOW_MAX_REPLIES; i++) turns.push(agent(`Invented reply ${i} about the content.`));
    turns.push(agent('"hold up" means to stay convincing.'));
    const material = checkMaterial(turns, 0, { expression: 'hold up' });
    expect(material.replies).toBe(WINDOW_MAX_REPLIES);
    expect(material.picked).toBe('opening');
    expect(material.reply).not.toContain('stay convincing');
    expect(material.reply.length).toBeLessThanOrEqual(FALLBACK_MATERIAL + 10);
    expect(material.reply).toContain('Invented reply 0');
  });

  it('keeps picked text within its limit and says when there is no reply', () => {
    const long = Array.from({ length: 400 }, (_, i) => `Paragraph ${i} says "hold up" again.`).join('\n\n');
    const material = checkMaterial([user('Q'), agent(long)], 0, { expression: 'hold up' });
    expect(material.reply.length).toBeLessThanOrEqual(MAX_REPLY_MATERIAL + 10);
    expect(checkMaterial([user('Q')], 0, { expression: 'hold up' })).toMatchObject({ picked: 'none', reply: '' });
  });
});
