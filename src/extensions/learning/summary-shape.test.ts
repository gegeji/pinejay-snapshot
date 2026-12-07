import { describe, expect, it } from 'vitest';

import { isInternalPromptSummary, stripLeadingInternalReferences } from './summary-shape.js';

describe('isInternalPromptSummary', () => {
  it.each([
    'message206继续m4，先复习上一节的内容',
    '回应message49，补充解释',
    'Reviewed the earlier idea (see message_206) and extended it',
    '先说结论。msg_12 里提到的例子再讲一遍',
    'MESSAGE206 follow-up',
    '讲解了对比，继续m4的内容',
    '回应m4，补充一个例子',
    'm4继续往下讲',
    '<context>补充</context>',
    'message 206 follow-up',
    '  Message-206: recap',
    'msg 12 again',
    'ｍｅｓｓａｇｅ２０６继续ｍ４，先复习',
    '回应message４９，补充',
    '讲解了对比，继续ｍ４的内容',
  ])('rejects %s', (summary) => {
    expect(isInternalPromptSummary(summary)).toBe(true);
  });

  it.each([
    'Explained message passing between processes',
    'Showed the message 3 times to make the point',
    'The messages 2 and 3 are different; compared them',
    'A short message about contrast and colour',
    '继续讲解对比与层次，并回应学生关于色彩的提问',
    'The M4 motorway example shows scale',
    'Compared the m4 and m5 chips',
    '用雅典学院解释构图与焦点。',
    'Explained that a message 206 words long is too dense',
    '３ 个例子说明了对比',
  ])('lets %s through', (summary) => {
    expect(isInternalPromptSummary(summary)).toBe(false);
  });
});

describe('stripLeadingInternalReferences', () => {
  it.each([
    ['message206继续m4，先复习上一节的内容', '先复习上一节的内容'],
    ['message65继续m4：讲解了配色的三个原则', '讲解了配色的三个原则'],
    ['  msg_69 继续 m4 ，  对比两种图表', '对比两种图表'],
    ['回应message49，补充了坐标轴的解释', '补充了坐标轴的解释'],
    ['回应message55：说明了为什么选柱状图', '说明了为什么选柱状图'],
    ['回应msg_62。给出了一个例子', '给出了一个例子'],
    ['message 206继续m4，先复习', '先复习'],
    ['message-206继续m4，先复习', '先复习'],
    ['ｍｅｓｓａｇｅ２０６继续ｍ４，先复习，保留全角，标点', '先复习，保留全角，标点'],
    ['回应ｍｓｇ＿４９，补充了图例', '补充了图例'],
  ])('turns %s into %s', (input, expected) => {
    expect(stripLeadingInternalReferences(input)).toBe(expected);
    expect(stripLeadingInternalReferences(expected)).toBe(expected);
  });

  it('leaves ordinary text, mid-text references and text that would become empty alone', () => {
    expect(stripLeadingInternalReferences('讲解了对比')).toBe('讲解了对比');
    expect(stripLeadingInternalReferences('先讲配色，回应message49')).toBe('先讲配色，回应message49');
    expect(stripLeadingInternalReferences('message206继续m4，')).toBe('message206继续m4，');
  });
});
