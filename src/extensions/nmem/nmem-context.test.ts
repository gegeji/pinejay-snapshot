import { describe, expect, it } from 'vitest';

import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { nmemSettings } from './host-context.js';
import { renderNmemContextBlock, sourceAppForProvider } from './nmem-context.js';

nmemSettings.set(hostExtensionSettings);

describe('sourceAppForProvider', () => {
  it('maps NanoClaw providers to Nowledge source apps', () => {
    expect(sourceAppForProvider('codex')).toBe('codex');
    expect(sourceAppForProvider('claude')).toBe('claude-code');
    expect(sourceAppForProvider('gemini')).toBe('gemini');
    expect(sourceAppForProvider(null)).toBe('codex');
  });
});

describe('renderNmemContextBlock', () => {
  it('renders a bounded XML-ish block from context bundle JSON', () => {
    const block = renderNmemContextBlock(
      JSON.stringify({
        generated_at: '2026-06-11T00:00:00Z',
        agent_profile: { agent_id: 'qa_agent', display_name: 'QA Agent' },
        active_space: { space_name: 'Default', primary_space_id: 'default' },
        working_memory: { exists: true, content: '# Working Memory\n\n- Use the channel policy.' },
      }),
      'codex',
    );
    expect(block).toContain('nanoclaw:nmem-context:start');
    expect(block).toContain('source_app="codex"');
    expect(block).toContain('<working_memory>');
    expect(block).toContain('Use the channel policy.');
  });

  it('returns null when the bundle has no usable memory context', () => {
    expect(renderNmemContextBlock(JSON.stringify({ working_memory: { exists: false } }), 'codex')).toBeNull();
  });
});
