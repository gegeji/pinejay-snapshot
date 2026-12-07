import { describe, expect, it } from 'vitest';

import { renderChronicleFactWrites } from './agent-instruction-fragment.js';

describe('chronicle fact-write instruction', () => {
  it('tells the Chronicle agent to write facts only with chronicle_write', () => {
    const text = renderChronicleFactWrites({ id: 'chronicle_agent' });

    expect(text).toContain('chronicle_write');
    expect(text).toContain('AGENT_MEMORY.md');
    expect(text).toMatch(/\(v\d+\)/);
  });

  it('leaves every other group out', () => {
    expect(renderChronicleFactWrites({ id: 'chronicle_compiler' })).toBeNull();
    expect(renderChronicleFactWrites({ id: 'main' })).toBeNull();
  });
});
