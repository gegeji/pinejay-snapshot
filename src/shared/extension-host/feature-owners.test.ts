import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  containerSkillEnabled,
  containerSkillOwner,
  mcpToolModuleCallable,
  mcpToolModuleEnabled,
  mcpToolModuleOwner,
  parseMcpToolModuleFollows,
  parseMcpToolModuleOwner,
  parseMcpToolModuleToolNames,
  parseSkillOwner,
} from './feature-owners.js';

describe('parseMcpToolModuleOwner', () => {
  it('reads the owner from a one-line or a wrapped call', () => {
    expect(parseMcpToolModuleOwner("registerModuleTools('voice', 'tts', [tool]);", 'voice')).toBe('tts');
    expect(
      parseMcpToolModuleOwner("registerModuleTools(\n  'chronicle',\n  'chronicle',\n  tools,\n);", 'chronicle'),
    ).toBe('chronicle');
    expect(parseMcpToolModuleOwner("registerModuleTools('cli', 'cli', []);", 'cli')).toBe('cli');
  });

  it('reads null as a tool of the container itself', () => {
    expect(parseMcpToolModuleOwner("registerModuleTools('core', null, [sendMessage]);", 'core')).toBeNull();
  });

  it('answers undefined when the module declares no owner', () => {
    expect(parseMcpToolModuleOwner("registerModuleTools('core', [sendMessage]);", 'core')).toBeUndefined();
    expect(
      parseMcpToolModuleOwner(
        "// registerModuleTools('core', 'tts', []);\n/* registerModuleTools('core', 'tts', []) */",
        'core',
      ),
    ).toBeUndefined();
    expect(parseMcpToolModuleOwner("registerModuleTools('other', 'x', []);", 'core')).toBeUndefined();
  });
});

describe('parseSkillOwner', () => {
  it('reads the extension key from the front matter only', () => {
    expect(
      parseSkillOwner('---\nname: voice-reply\nextension: tts\ndescription: d\n---\n\n# Body\nextension: no\n'),
    ).toBe('tts');
    expect(parseSkillOwner('---\nname: ask\ndescription: d\n---\n\nextension: tts\n')).toBeNull();
    expect(() => parseSkillOwner('---\nname: x\nextensions: tts\n---\n')).toThrow(/Unknown SKILL.md front matter key/);
    expect(() => parseSkillOwner('---\nname: x\nowner: tts\n---\n')).toThrow(/"extension"/);
    expect(parseSkillOwner('# No front matter\nextension: tts\n')).toBeNull();
  });
});

describe('declarations in the checkout', () => {
  it('reads tool module owners from the registration calls', () => {
    expect(mcpToolModuleOwner('core')).toBeNull();
    expect(mcpToolModuleOwner('voice')).toBe('tts');
    expect(mcpToolModuleOwner('hermes-review')).toBe('hermes');
    expect(() => mcpToolModuleOwner('no-such-module')).toThrow(/no source file/);
  });

  it('leaves out a module only when its owner is disabled', () => {
    expect(mcpToolModuleEnabled('voice', ['tts'])).toBe(false);
    expect(mcpToolModuleEnabled('voice', ['wiki'])).toBe(true);
    expect(mcpToolModuleEnabled('core', ['tts', 'cli', 'wiki'])).toBe(true);
  });

  it('reads shared skill owners from the front matter', () => {
    expect(containerSkillOwner('voice-reply')).toBe('tts');
    expect(containerSkillOwner('widget-author')).toBe('widget');
    expect(containerSkillOwner('self-customize')).toBe('self-mod');
    expect(containerSkillOwner('ask')).toBeNull();
    expect(containerSkillOwner('no-such-skill')).toBeNull();
    expect(containerSkillEnabled('voice-reply', ['tts'])).toBe(false);
    expect(containerSkillEnabled('voice-reply', [])).toBe(true);
    expect(containerSkillEnabled('ask', ['tts', 'widget', 'self-mod'])).toBe(true);
  });
});

describe('a shared skill directory without a readable SKILL.md', () => {
  it('is an error, not a skill of the container', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-owners-'));
    fs.mkdirSync(path.join(root, 'container', 'skills', 'broken'), { recursive: true });
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      expect(() => containerSkillOwner('broken')).toThrow(/no readable SKILL.md/);
      expect(containerSkillOwner('not-shared')).toBeNull();
    } finally {
      cwd.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('parseMcpToolModuleToolNames', () => {
  it('reads the name of every tool definition and skips comments', () => {
    const source = `
      // tool: { name: 'commented_out' }
      export const a = { tool: { name: 'first_tool', description: 'x' } };
      export const b = {
        tool: {
          name: 'second_tool',
        },
      };
    `;
    expect(parseMcpToolModuleToolNames(source)).toEqual(['first_tool', 'second_tool']);
  });
});

describe('parseMcpToolModuleFollows', () => {
  it('reads the tool each definition follows, from its own definition only', () => {
    const source = `
      defineTool({ name: 'base_tool', description: 'x', input, handler });
      defineTool({
        name: 'added_tool',
        // follows: 'commented_out'
        follows: 'base_tool',
        description: 'y',
      });
      defineTool({ name: 'plain_tool', description: 'z' });
    `;
    expect(parseMcpToolModuleFollows(source)).toEqual({ added_tool: 'base_tool' });
  });
});

describe('mcpToolModuleCallable', () => {
  it('follows the allowlist the container applies to its tool list', () => {
    expect(mcpToolModuleCallable('scheduling', undefined)).toBe(true);
    expect(mcpToolModuleCallable('scheduling', ['schedule_task'])).toBe(true);
    expect(mcpToolModuleCallable('scheduling', ['send_message'])).toBe(false);
    expect(mcpToolModuleCallable('scheduling', [])).toBe(false);
  });

  it('counts a tool granted because it follows a listed one in another module', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feature-owners-follows-'));
    const dir = path.join(root, 'container', 'agent-runner', 'src', 'shared', 'mcp-tools');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'extra.ts'),
      "registerModuleTools('extra', null, [defineTool({ name: 'extra_tool', follows: 'base_tool' })]);",
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      expect(mcpToolModuleCallable('extra', ['base_tool'])).toBe(true);
      expect(mcpToolModuleCallable('extra', ['send_message'])).toBe(false);
    } finally {
      cwd.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not narrow a module that defines no tools', () => {
    expect(mcpToolModuleCallable('cli', [])).toBe(true);
  });
});
