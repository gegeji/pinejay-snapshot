import { describe, it, expect } from 'bun:test';
import { epubOutliner } from './epub-outliner.js';

describe('epubOutliner AgentDefinition', () => {
  it('runs in background', () => {
    expect(epubOutliner.background).toBe(true);
  });

  it('description triggers on EPUB outline tasks', () => {
    expect(epubOutliner.description.toLowerCase()).toContain('epub');
    expect(epubOutliner.description.toLowerCase()).toMatch(/outline|大纲/);
  });

  it('prompt instructs the subagent to call send_message at end', () => {
    expect(epubOutliner.prompt).toMatch(/send_message/);
    expect(epubOutliner.prompt).toMatch(/SUCCESS|PARTIAL|FAILURE/);
  });

  it('prompt references the format guide path', () => {
    expect(epubOutliner.prompt).toContain('/app/skills/read-epub/examples/chapter_outline_example.md');
  });

  it('prompt requires Chinese output', () => {
    expect(epubOutliner.prompt).toMatch(/中文|Chinese/);
  });

  it('allows the tools needed to read chapters and write outlines', () => {
    expect(epubOutliner.tools).toContain('Read');
    expect(epubOutliner.tools).toContain('Write');
    expect(epubOutliner.tools).toContain('Bash');
    expect(epubOutliner.tools).toContain('mcp__nanoclaw__send_message');
  });
});
