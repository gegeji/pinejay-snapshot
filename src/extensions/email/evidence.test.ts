import { describe, expect, it } from 'vitest';
import { evidenceMatchKey, findEmailEvidenceIssues, isNoAction } from './evidence.js';

const bloomberg = {
  id: 1,
  subject: 'Manus rebounds',
  body:
    'months later, that reset is looking rather lucrative: Manus is raising about \n' +
    '$500 million at a$4 billion valuation \n<https://www.bloomberg.com/news/articles/2026-09-17/manus?cmpid=eveapac>\n' +
    ', sources said. Huawei is bringing forward \n<https://www.bloomberg.com/news/articles/x>\n the debut of its next-generation Ascend 960DT chip',
};
const substack = {
  id: 2,
  subject: 'Drop Site Daily',
  body: 'The Federal Reserve Board raised [ https://substack.com/redirect/f90ce044?j=eyJ1 ] interest rates by a quarter point.',
};
const campus = {
  id: 3,
  subject: 'CCS Program Launch',
  body: 'Students who withdraw post\u2011offer\u2011acceptance will lose eligibility &amp; priority.\u200b',
};
const cloudflare = {
  id: 4,
  subject: 'example.com is active',
  body: 'The current Cloudflare nameservers for example.com:\n\n- roman.ns.cloudflare.com\n- sunny.ns.cloudflare.com',
};
const scholarTraditional = {
  id: 5,
  subject: '"vector database" - 新的搜尋結果',
  body: '你追蹤了 ["vector database"] 的最新搜尋結果，因此 Google 學術搜尋傳送這封郵件給你。',
};
const scholarSimplified = {
  id: 6,
  subject: '"vector search" - 新的结果',
  body: '… This work makes the following three contributions: 1) We formulate distributed\n\nvector search as a joint locality problem\nGoogle 学术搜索发送此邮件，是因为您关注了 ["vector search"] 的新搜索结果。',
};
const rows = [bloomberg, substack, campus, cloudflare, scholarTraditional, scholarSimplified];

function displayed(email_id: number, quotes: string[]) {
  return {
    email_id,
    status: 'displayed',
    action: '无需处理。',
    evidence: quotes.map((quote) => ({ field: 'summary', quote })),
  };
}

describe('email evidence matching', () => {
  it('accepts quotes that differ from the stored text only by link annotations, spacing, hyphens, entities and bullets', () => {
    const issues = findEmailEvidenceIssues(rows, [
      displayed(1, [
        'Manus is raising about $500 million at a $4 billion valuation, sources said',
        'Huawei is bringing forward the debut of its next-generation Ascend 960DT chip',
      ]),
      displayed(2, ['The Federal Reserve Board raised interest rates by a quarter point.']),
      displayed(3, ['Students who withdraw post-offer-acceptance will lose eligibility & priority.']),
      displayed(4, [
        'The current Cloudflare nameservers for example.com: roman.ns.cloudflare.com sunny.ns.cloudflare.com',
        'The current Cloudflare nameservers for example.com: - roman.ns.cloudflare.com - sunny.ns.cloudflare.com',
      ]),
    ]);
    expect(issues).toEqual([]);
  });

  it('accepts quotes that differ only by letter case or by literal line-break escapes', () => {
    const issues = findEmailEvidenceIssues(rows, [
      displayed(1, ['huawei is bringing forward the debut']),
      displayed(4, ['The current Cloudflare nameservers for example.com:\\n\\n- roman.ns.cloudflare.com']),
    ]);
    expect(issues).toEqual([]);
  });

  it('rejects translation and paraphrase of the saved source', () => {
    const issues = findEmailEvidenceIssues(rows, [
      displayed(5, ['Google 学术搜索发送此邮件，是因为您关注了 ["vector database"] 的新搜索结果']),
      displayed(6, ['The work makes the following three contributions']),
      displayed(1, ['Manus is raising about $600 million']),
    ]);
    expect(issues.map((issue) => [issue.email_id, issue.problem])).toEqual([
      [5, 'quote-not-in-source'],
      [6, 'quote-not-in-source'],
      [1, 'quote-not-in-source'],
    ]);
  });

  it('accepts quotes from an email merged into the displayed one, not from unrelated emails in the batch', () => {
    const quote = 'Google 学术搜索发送此邮件，是因为您关注了 ["vector search"] 的新搜索结果。';
    expect(
      findEmailEvidenceIssues(rows, [displayed(5, [quote]), { email_id: 6, status: 'merged', merged_into: 5 }]),
    ).toEqual([]);
    expect(findEmailEvidenceIssues(rows, [displayed(5, [quote]), displayed(6, ['This work makes'])])).toMatchObject([
      { email_id: 5, problem: 'quote-not-in-source', index: 0 },
    ]);
  });

  it('requires action and deadline evidence unless the action is a no-action record', () => {
    expect(isNoAction('无需处理。')).toBe(true);
    expect(isNoAction('无需处理；若据此作判断，先核实进展。')).toBe(true);
    expect(isNoAction('登录 PBMS 提交报销')).toBe(false);
    const issues = findEmailEvidenceIssues(rows, [
      { ...displayed(2, ['The Federal Reserve Board raised']), action: '复核利率影响', deadline: '2026-10-19' },
    ]);
    expect(issues).toMatchObject([
      { email_id: 2, problem: 'missing-field-evidence', field: 'action' },
      { email_id: 2, problem: 'missing-field-evidence', field: 'deadline' },
    ]);
  });

  it('treats a quote made only of a link or whitespace as empty', () => {
    expect(evidenceMatchKey(' <https://example.com/x> \n')).toBe('');
    expect(findEmailEvidenceIssues(rows, [displayed(1, ['<https://example.com>'])])).toMatchObject([
      { email_id: 1, problem: 'empty-quote' },
    ]);
  });
});
