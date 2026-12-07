import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  composeAgentInstructions,
  memoryNoteForThread,
  PRODUCT_INSTRUCTION_ROOTS,
  removeUserLevelInstructionFiles,
} from './agent-instructions.js';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-instructions-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('composeAgentInstructions', () => {
  it('expands the composed file once and ignores instruction files planted beside it', () => {
    fs.mkdirSync(path.join(root, '.agent-instructions'));
    fs.mkdirSync(path.join(root, '.claude', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(root, '.agent-instructions', 'CLAUDE.local.md'), 'persona text\n');
    fs.writeFileSync(path.join(root, 'AGENT_MEMORY.md'), 'memory text\n');
    fs.writeFileSync(path.join(root, 'CLAUDE.local.md'), 'planted root\n');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'planted agents\n');
    fs.writeFileSync(path.join(root, '.claude', 'rules', 'x.md'), 'planted rule\n');
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'planted entry\n');
    fs.writeFileSync(
      path.join(root, '.agent-instructions', 'CLAUDE.md'),
      '@./.agent-instructions/CLAUDE.local.md\n@./AGENT_MEMORY.md\n',
    );

    const text = composeAgentInstructions('addendum', root) ?? '';

    expect(text.match(/persona text/g)).toHaveLength(1);
    expect(text.match(/memory text/g)).toHaveLength(1);
    expect(text).toContain('addendum');
    expect(text).not.toContain('planted');
  });

  it('resolves imports inside a moved instruction file against the group root', () => {
    fs.mkdirSync(path.join(root, '.agent-instructions'));
    fs.writeFileSync(path.join(root, 'rules.md'), 'root rule text\n');
    fs.writeFileSync(path.join(root, '.agent-instructions', 'CLAUDE.local.md'), '@./rules.md\n');
    fs.writeFileSync(path.join(root, '.agent-instructions', 'CLAUDE.md'), '@./.agent-instructions/CLAUDE.local.md\n');

    expect(composeAgentInstructions(undefined, root)).toContain('root rule text');
  });

  it('does not import a file reached through a link out of the group', () => {
    const outside = path.join(root, 'outside.md');
    const group = path.join(root, 'group');
    fs.mkdirSync(group);
    fs.writeFileSync(outside, 'outside text\n');
    fs.symlinkSync(outside, path.join(group, 'AGENT_MEMORY.md'));
    fs.mkdirSync(path.join(group, '.agent-instructions'));
    fs.writeFileSync(path.join(group, '.agent-instructions', 'CLAUDE.md'), '@./AGENT_MEMORY.md\n');

    expect(composeAgentInstructions(undefined, group) ?? '').not.toContain('outside text');
  });
});

describe('fragments linked into product code', () => {
  it('expands them only for a caller that trusts that root', () => {
    const product = path.join(root, 'product');
    const group = path.join(root, 'group');
    fs.mkdirSync(product);
    fs.mkdirSync(path.join(group, '.agent-instructions'), { recursive: true });
    fs.mkdirSync(path.join(group, '.claude-fragments'));
    fs.writeFileSync(path.join(product, 'tool.md'), 'tool guidance\n');
    fs.symlinkSync(path.join(product, 'tool.md'), path.join(group, '.claude-fragments', 'tool.md'));
    fs.writeFileSync(path.join(group, '.agent-instructions', 'CLAUDE.md'), '@./.claude-fragments/tool.md\n');

    expect(composeAgentInstructions(undefined, group, [fs.realpathSync(product)])).toContain('tool guidance');
    expect(composeAgentInstructions(undefined, group) ?? '').not.toContain('tool guidance');
  });
});

describe('product instruction roots', () => {
  function group(): string {
    const dir = path.join(root, 'group');
    fs.mkdirSync(path.join(dir, '.agent-instructions'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.claude-fragments'));
    return dir;
  }
  function importLink(dir: string, target: string): void {
    fs.symlinkSync(target, path.join(dir, '.claude-fragments', 'link.md'));
    fs.writeFileSync(path.join(dir, '.agent-instructions', 'CLAUDE.md'), '@./.claude-fragments/link.md\n');
  }

  it('name only the shared skills and the tool guides', () => {
    expect([...PRODUCT_INSTRUCTION_ROOTS]).toEqual(['/app/skills', '/app/src/shared/mcp-tools']);
  });

  it('expand a guide inside a trusted directory', () => {
    const guides = path.join(root, 'app', 'src', 'shared', 'mcp-tools');
    fs.mkdirSync(guides, { recursive: true });
    fs.writeFileSync(path.join(guides, 'core.instructions.md'), 'core guide\n');
    const dir = group();
    importLink(dir, path.join(guides, 'core.instructions.md'));
    expect(composeAgentInstructions(undefined, dir, [fs.realpathSync(guides)])).toContain('core guide');
  });

  it('refuse a link that climbs out of a trusted directory, leads to a sibling directory or to another path', () => {
    const guides = path.join(root, 'app', 'src', 'shared', 'mcp-tools');
    fs.mkdirSync(guides, { recursive: true });
    fs.mkdirSync(path.join(root, 'app', 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app', 'src', 'core', 'secret.md'), 'sibling text\n');
    fs.writeFileSync(path.join(root, 'etc.md'), 'other mount text\n');
    const roots = [fs.realpathSync(guides)];

    for (const target of [
      path.join(guides, '..', '..', 'core', 'secret.md'),
      path.join(guides, '..', '..', '..', '..', 'etc.md'),
      path.join(root, 'etc.md'),
    ]) {
      const dir = path.join(root, `group-${path.basename(target)}-${Math.random().toString(36).slice(2)}`);
      fs.mkdirSync(path.join(dir, '.agent-instructions'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.claude-fragments'));
      importLink(dir, target);
      const text = composeAgentInstructions(undefined, dir, roots) ?? '';
      expect(text).not.toContain('sibling text');
      expect(text).not.toContain('other mount text');
    }
  });

  it('are the default, so no provider has to pass them', () => {
    const providers = path.join(import.meta.dir);
    for (const file of ['claude.ts', 'codex.ts']) {
      const source = fs.readFileSync(path.join(providers, file), 'utf8');
      const calls = source.match(/composeAgentInstructions\([^)]*\)/g) ?? [];
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call.split(',').length).toBe(1);
    }
  });
});

describe('memoryNoteForThread', () => {
  let state: string;
  let restarts = 0;

  beforeEach(() => {
    state = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-state-'));
  });

  afterEach(() => {
    fs.rmSync(state, { recursive: true, force: true });
  });

  async function afterRestart(): Promise<typeof memoryNoteForThread> {
    restarts += 1;
    const mod = (await import(`./agent-instructions.js?restart=${restarts}`)) as {
      memoryNoteForThread: typeof memoryNoteForThread;
    };
    return mod.memoryNoteForThread;
  }

  function writeMemory(text: string): void {
    fs.writeFileSync(path.join(root, 'AGENT_MEMORY.md'), text);
  }

  it('adds nothing to a new thread, whose instructions already hold the memory', () => {
    writeMemory('first\n');
    expect(memoryNoteForThread('thread-new', false, state, root).text).toBeNull();
  });

  it('does not repeat unchanged memory when a restarted container resumes the thread', async () => {
    writeMemory('first\n');
    memoryNoteForThread('thread-a', false, state, root);

    const restarted = await afterRestart();
    expect(restarted('thread-a', true, state, root).text).toBeNull();
  });

  it('reports changed memory once, and not again after a restart once delivered', async () => {
    writeMemory('first\n');
    memoryNoteForThread('thread-a', false, state, root);
    writeMemory('second\n');

    const note = memoryNoteForThread('thread-a', true, state, root);
    expect(note.text).toContain('second');
    note.commit();
    expect(memoryNoteForThread('thread-a', true, state, root).text).toBeNull();

    const restarted = await afterRestart();
    expect(restarted('thread-a', true, state, root).text).toBeNull();
  });

  it('reports the change again when the turn carrying it never completed', async () => {
    writeMemory('first\n');
    memoryNoteForThread('thread-a', false, state, root);
    writeMemory('second\n');
    expect(memoryNoteForThread('thread-a', true, state, root).text).toContain('second');

    const restarted = await afterRestart();
    expect(restarted('thread-a', true, state, root).text).toContain('second');
  });

  it('tells a resumed thread when its memory was cleared, once', async () => {
    writeMemory('first\n');
    memoryNoteForThread('thread-a', false, state, root);
    writeMemory('\n');

    const note = memoryNoteForThread('thread-a', true, state, root);
    expect(note.text).toContain('AGENT_MEMORY.md is now empty');
    expect(note.text).not.toContain('first');
    note.commit();

    const restarted = await afterRestart();
    expect(restarted('thread-a', true, state, root).text).toBeNull();
  });

  it('says nothing about empty memory to a thread that started with it empty', () => {
    writeMemory('\n');
    memoryNoteForThread('thread-empty', false, state, root);
    expect(memoryNoteForThread('thread-empty', true, state, root).text).toBeNull();
  });

  it('reports memory to a resumed thread it has no delivery record for', () => {
    writeMemory('first\n');
    memoryNoteForThread('thread-a', false, state, root);
    expect(memoryNoteForThread('thread-other', true, state, root).text).toContain('first');
  });
});

describe('removeUserLevelInstructionFiles', () => {
  it('removes planted Codex instruction and hook files and leaves credentials and skills', () => {
    const codexHome = path.join(root, 'codex');
    fs.mkdirSync(path.join(codexHome, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), 'x');
    fs.writeFileSync(path.join(codexHome, 'AGENTS.override.md'), 'x');
    fs.writeFileSync(path.join(codexHome, 'hooks.json'), '{}');
    fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');

    const removed = removeUserLevelInstructionFiles({ CODEX_HOME: codexHome });

    expect(removed).toHaveLength(3);
    expect(fs.existsSync(path.join(codexHome, 'skills'))).toBe(true);
    expect(fs.existsSync(path.join(codexHome, 'auth.json'))).toBe(true);
    expect(removeUserLevelInstructionFiles({ CODEX_HOME: codexHome })).toEqual([]);
  });
});
