import { describe, expect, it, vi } from 'vitest';

import { createVoiceDraftGenerator, DEFAULT_VOICE_DRAFT_MODEL, VOICE_DRAFT_INSTRUCTIONS } from './draft-generator.js';

const input = {
  startedAt: '2026-12-03T14:08:02.323Z',
  title: null,
  transcript: [
    { id: 'u1', role: 'user' as const, text: '周六去了姑姑家', at: '2026-12-03T14:08:10.000Z' },
    { id: 'a1', role: 'assistant' as const, text: '吃了什么？', at: '2026-12-03T14:08:12.000Z' },
    { id: 'u2', role: 'user' as const, text: '酸菜鱼', at: '2026-12-03T14:08:15.000Z' },
  ],
  lookedUpCards: [],
};

function capture() {
  const bodies: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ date: '2026-12-03', title: '姑姑家', text: '正文' }) } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  return { bodies, fetchImpl };
}

describe('voice diary draft writer', () => {
  it('uses the strongest model by default and lets the setting override it', async () => {
    const { bodies, fetchImpl } = capture();
    await createVoiceDraftGenerator({ apiKey: () => 'sk-test', fetchImpl })(input);
    await createVoiceDraftGenerator({ apiKey: () => 'sk-test', model: () => 'gpt-6.2-sol', fetchImpl })(input);
    await createVoiceDraftGenerator({ apiKey: () => 'sk-test', model: () => '  ', fetchImpl })(input);
    expect(bodies.map((b) => b.model)).toEqual([DEFAULT_VOICE_DRAFT_MODEL, 'gpt-6.2-sol', DEFAULT_VOICE_DRAFT_MODEL]);
    expect(DEFAULT_VOICE_DRAFT_MODEL).toBe('gpt-6.2-astra');
  });

  it('asks for every detail in order instead of a summary, and keeps looked-up material out of the diary', async () => {
    const { bodies, fetchImpl } = capture();
    await createVoiceDraftGenerator({ apiKey: () => 'sk-test', fetchImpl })(input);
    const system = bodies[0].messages[0];
    expect(system).toEqual({ role: 'system', content: VOICE_DRAFT_INSTRUCTIONS });
    for (const phrase of ['每一个具体细节', '不要概括成总结', '篇幅不设上限', '用户回答助手提问', '网上查到的资料']) {
      expect(VOICE_DRAFT_INSTRUCTIONS).toContain(phrase);
    }
    expect(bodies[0].messages[1].content).toContain('用户：酸菜鱼');
  });

  it('falls back to the spoken lines when the model cannot be reached', async () => {
    const fetchImpl = vi.fn(async () => new Response('down', { status: 503 })) as typeof fetch;
    const draft = await createVoiceDraftGenerator({ apiKey: () => 'sk-test', fetchImpl })(input);
    expect(draft.text).toBe('周六去了姑姑家\n\n酸菜鱼');
  });
});
