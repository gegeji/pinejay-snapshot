import { describe, it, expect } from 'vitest';
import { terminalConfig, terminalFontFamily } from './terminal-options.js';

describe('unmodified GoTTY configuration', () => {
  it('requires both HTTP authentication and WS credentials, without URL commands or header forwarding', () => {
    const config = terminalConfig(0, 'operator:fixture');
    expect(config).toContain('address = "127.0.0.1"');
    expect(config).toContain('port = "0"');
    expect(config).toContain('enable_basic_auth = true');
    expect(config).toContain('credential = "operator:fixture"');
    expect(config).toContain('permit_arguments = false');
    expect(config).toContain('pass_headers = false');
  });
  it('passes the complete requested font fallback to the browser', () => {
    expect(terminalFontFamily.split(',').map((part) => part.trim())).toEqual([
      '"FiraCode Nerd Font"',
      '"Hiragino Sans JP"',
      '"Hiragino Sans TC"',
      '"Hiragino Sans SC"',
      'monospace',
    ]);
    expect(terminalConfig(0, 'operator:fixture')).toContain(`font_family = ${JSON.stringify(terminalFontFamily)}`);
  });
});
