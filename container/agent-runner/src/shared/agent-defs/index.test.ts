import { describe, it, expect } from 'bun:test';
import { agentDefs } from './index.js';

describe('agentDefs registry', () => {
  it('contains the epub-outliner subagent', () => {
    expect(agentDefs['epub-outliner']).toBeDefined();
  });

  it('marks the epub-outliner as background', () => {
    expect(agentDefs['epub-outliner'].background).toBe(true);
  });

  it('every registered agent has a non-empty prompt', () => {
    const entries = Object.entries(agentDefs);
    expect(entries.length).toBeGreaterThan(0);
    for (const [name, def] of entries) {
      expect(def.prompt, `agent ${name} prompt`).toBeDefined();
      expect(def.prompt.length, `agent ${name} prompt length`).toBeGreaterThan(50);
    }
  });
});
