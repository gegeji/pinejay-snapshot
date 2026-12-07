import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const TEST_DIR = path.join(os.tmpdir(), 'nanoclaw-test-claude-md-compose');
const GROUPS_DIR = path.join(TEST_DIR, 'groups');

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  return { ...actual, GROUPS_DIR };
});

const storedConfigs = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock('./group-config.js', () => ({ getGroupConfig: (id: string) => storedConfigs.get(id) ?? null }));

function setupGroup(folder: string, urlPrefetch: boolean | undefined) {
  const dir = path.join(GROUPS_DIR, folder);
  fs.mkdirSync(dir, { recursive: true });
  const config: Record<string, unknown> = {
    mcpServers: {},
    packages: { apt: [], npm: [] },
    additionalMounts: [],
    skills: 'all',
  };
  if (urlPrefetch !== undefined) config.urlPrefetch = urlPrefetch;
  storedConfigs.set(folder, config);
}

describe('composeGroupClaudeMd — url-prefetch guidance', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('writes feature-url-prefetch.md fragment when urlPrefetch is true', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    setupGroup('grp_urlpf_on', true);

    composeGroupClaudeMd({
      id: 'grp_urlpf_on',
      name: 'On',
      folder: 'grp_urlpf_on',
      created_at: new Date().toISOString(),
    });

    const fragmentPath = path.join(GROUPS_DIR, 'grp_urlpf_on', '.claude-fragments', 'feature-url-prefetch.md');
    expect(fs.existsSync(fragmentPath)).toBe(true);
    const content = fs.readFileSync(fragmentPath, 'utf8');
    expect(content).toContain('<prefetched_link');
    expect(content).toContain('read_prefetched_url');
    expect(content).toContain('Do NOT call WebFetch');

    const claudeMd = fs.readFileSync(path.join(GROUPS_DIR, 'grp_urlpf_on', '.agent-instructions', 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toContain('@./.claude-fragments/feature-url-prefetch.md');
  });

  it('does NOT write feature-url-prefetch.md when urlPrefetch is unset', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    setupGroup('grp_urlpf_off', undefined);

    composeGroupClaudeMd({
      id: 'grp_urlpf_off',
      name: 'Off',
      folder: 'grp_urlpf_off',
      created_at: new Date().toISOString(),
    });

    const fragmentPath = path.join(GROUPS_DIR, 'grp_urlpf_off', '.claude-fragments', 'feature-url-prefetch.md');
    expect(fs.existsSync(fragmentPath)).toBe(false);

    const claudeMd = fs.readFileSync(
      path.join(GROUPS_DIR, 'grp_urlpf_off', '.agent-instructions', 'CLAUDE.md'),
      'utf8',
    );
    expect(claudeMd).not.toContain('feature-url-prefetch.md');
  });

  it('does NOT write feature-url-prefetch.md when urlPrefetch is false', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    setupGroup('grp_urlpf_explicit_false', false);

    composeGroupClaudeMd({
      id: 'grp_urlpf_explicit_false',
      name: 'Off',
      folder: 'grp_urlpf_explicit_false',
      created_at: new Date().toISOString(),
    });

    const fragmentPath = path.join(
      GROUPS_DIR,
      'grp_urlpf_explicit_false',
      '.claude-fragments',
      'feature-url-prefetch.md',
    );
    expect(fs.existsSync(fragmentPath)).toBe(false);
  });

  it('materializes an empty shared file without installation guidance', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    setupGroup('grp_nmem_shared', undefined);

    composeGroupClaudeMd({
      id: 'grp_nmem_shared',
      name: 'Shared',
      folder: 'grp_nmem_shared',
      created_at: new Date().toISOString(),
    });

    const shared = fs.readFileSync(
      path.join(GROUPS_DIR, 'grp_nmem_shared', '.agent-instructions', '.claude-shared.md'),
      'utf8',
    );
    expect(shared).toBe('');
  });

  const group = (folder: string) => ({
    id: folder,
    name: folder,
    folder,
    created_at: new Date().toISOString(),
  });

  it('imports instruction files and the memory file once each, without treating them as fragments', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    setupGroup('grp_static', undefined);
    const instructions = path.join(GROUPS_DIR, 'grp_static', '.agent-instructions');
    fs.mkdirSync(instructions, { recursive: true });
    fs.writeFileSync(path.join(instructions, 'CLAUDE.static.md'), '# Static prompt\n');
    fs.writeFileSync(path.join(instructions, 'CLAUDE.local.md'), '# Local rules\n');

    composeGroupClaudeMd(group('grp_static'));

    const claudeMd = fs.readFileSync(path.join(GROUPS_DIR, 'grp_static', '.agent-instructions', 'CLAUDE.md'), 'utf8');
    for (const line of [
      '@./.agent-instructions/CLAUDE.static.md',
      '@./.agent-instructions/CLAUDE.local.md',
      '@./AGENT_MEMORY.md',
    ]) {
      expect(claudeMd.split(line)).toHaveLength(2);
    }
    expect(claudeMd).not.toContain('@./.claude-fragments/CLAUDE.static.md');
    expect(fs.readFileSync(path.join(instructions, 'CLAUDE.static.md'), 'utf8')).toBe('# Static prompt\n');
  });

  it('creates the instruction directory and an empty memory file, but no root CLAUDE.local.md', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    setupGroup('grp_fresh', undefined);

    composeGroupClaudeMd(group('grp_fresh'));

    const dir = path.join(GROUPS_DIR, 'grp_fresh');
    expect(fs.statSync(path.join(dir, '.agent-instructions')).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'AGENT_MEMORY.md'), 'utf8')).toBe('');
    expect(fs.existsSync(path.join(dir, 'CLAUDE.local.md'))).toBe(false);
  });

  it('keeps what the agent wrote to the memory file across composes', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    setupGroup('grp_memory', undefined);
    composeGroupClaudeMd(group('grp_memory'));
    fs.writeFileSync(path.join(GROUPS_DIR, 'grp_memory', 'AGENT_MEMORY.md'), 'prefers short answers\n');

    composeGroupClaudeMd(group('grp_memory'));

    expect(fs.readFileSync(path.join(GROUPS_DIR, 'grp_memory', 'AGENT_MEMORY.md'), 'utf8')).toBe(
      'prefers short answers\n',
    );
  });

  it('folds a CLAUDE.local.md recreated in the group root into the memory file and removes it', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    setupGroup('grp_recreated', undefined);
    const dir = path.join(GROUPS_DIR, 'grp_recreated');
    fs.writeFileSync(path.join(dir, 'AGENT_MEMORY.md'), 'existing note');
    fs.writeFileSync(path.join(dir, 'CLAUDE.local.md'), 'new persona the agent wrote\n');

    composeGroupClaudeMd(group('grp_recreated'));

    expect(fs.existsSync(path.join(dir, 'CLAUDE.local.md'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'AGENT_MEMORY.md'), 'utf8')).toBe(
      'existing note\n\nnew persona the agent wrote\n',
    );
    expect(fs.readFileSync(path.join(dir, '.agent-instructions', 'CLAUDE.md'), 'utf8')).not.toContain(
      '@./CLAUDE.local.md',
    );
  });

  it('removes a root CLAUDE.local.md symlink without reading its target', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    setupGroup('grp_link', undefined);
    const dir = path.join(GROUPS_DIR, 'grp_link');
    const outside = path.join(TEST_DIR, 'outside-secret.txt');
    fs.writeFileSync(outside, 'SECRET');
    fs.symlinkSync(outside, path.join(dir, 'CLAUDE.local.md'));

    composeGroupClaudeMd(group('grp_link'));

    expect(() => fs.lstatSync(path.join(dir, 'CLAUDE.local.md'))).toThrow();
    expect(fs.readFileSync(path.join(dir, 'AGENT_MEMORY.md'), 'utf8')).not.toContain('SECRET');
    expect(fs.readFileSync(outside, 'utf8')).toBe('SECRET');
  });

  it('advertises learning tools only to groups with an explicit domain adapter', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    setupGroup('grp_plain', undefined);
    setupGroup('grp_learning', undefined);
    fs.writeFileSync(path.join(GROUPS_DIR, 'grp_learning', 'learning-domain.json'), '{}');

    for (const folder of ['grp_plain', 'grp_learning']) {
      composeGroupClaudeMd({
        id: folder,
        name: folder,
        folder,
        created_at: new Date().toISOString(),
      });
    }

    expect(
      fs.readFileSync(path.join(GROUPS_DIR, 'grp_plain', '.agent-instructions', 'CLAUDE.md'), 'utf8'),
    ).not.toContain('module-learning.md');
    expect(
      fs.readFileSync(path.join(GROUPS_DIR, 'grp_learning', '.agent-instructions', 'CLAUDE.md'), 'utf8'),
    ).toContain('module-learning.md');
  });
});

describe('composeGroupClaudeMd — extension instruction fragments', () => {
  const group = {
    id: 'grp_fragments',
    name: 'Fragments',
    folder: 'grp_fragments',
    created_at: new Date().toISOString(),
  };

  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(async () => {
    const { installInstructionFragments } = await import('./claude-md-compose.js');
    installInstructionFragments([]);
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('leaves out the tool instructions and feature notes of disabled extensions', async () => {
    const { planGroupClaudeMd } = await import('./claude-md-compose.js');
    const plan = (disabledExtensions: string[]) =>
      planGroupClaudeMd(group, {
        sourceDir: path.join(GROUPS_DIR, group.folder),
        mcpServers: {},
        urlPrefetch: true,
        disabledExtensions,
      });
    const full = plan([]);
    expect(full.fragments.has('module-self-mod.md')).toBe(true);
    expect(full.fragments.has('module-agents.md')).toBe(true);
    expect(full.fragments.has('feature-url-prefetch.md')).toBe(true);

    const reduced = plan(['self-mod', 'x-browser']);
    expect(reduced.fragments.has('module-self-mod.md')).toBe(false);
    expect(reduced.fragments.has('feature-url-prefetch.md')).toBe(false);
    expect(reduced.body).not.toContain('module-self-mod.md');
    expect(reduced.fragments.has('module-agents.md')).toBe(true);
    expect(reduced.fragments.has('module-core.md')).toBe(true);
  });

  it('plans contributed fragments as inline imports', async () => {
    const { planGroupClaudeMd } = await import('./claude-md-compose.js');
    const plan = planGroupClaudeMd(group, {
      sourceDir: path.join(GROUPS_DIR, group.folder),
      mcpServers: {},
      urlPrefetch: false,
      contributedFragments: new Map([['learned-rules', '## Learned\n']]),
    });
    expect(plan.fragments.get('learned-rules.md')).toEqual({ type: 'inline', content: '## Learned\n' });
    expect(plan.body).toContain('@./.claude-fragments/learned-rules.md');
  });

  it('writes a rendered fragment at spawn and prunes it once the render returns null', async () => {
    const { composeGroupClaudeMd, installInstructionFragments } = await import('./claude-md-compose.js');
    setupGroup(group.folder, false);
    let content: string | null = '## Learned\n- prefers short replies\n';
    const seen: string[] = [];
    installInstructionFragments([
      {
        name: 'learned-rules',
        render: (g) => {
          seen.push(g.id);
          return content;
        },
      },
    ]);

    composeGroupClaudeMd(group);
    const fragmentPath = path.join(GROUPS_DIR, group.folder, '.claude-fragments', 'learned-rules.md');
    expect(seen).toEqual([group.id]);
    expect(fs.lstatSync(fragmentPath).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(fragmentPath, 'utf8')).toBe(content);
    expect(fs.readFileSync(path.join(GROUPS_DIR, group.folder, '.agent-instructions', 'CLAUDE.md'), 'utf8')).toContain(
      '@./.claude-fragments/learned-rules.md',
    );

    content = null;
    composeGroupClaudeMd(group);
    expect(fs.existsSync(fragmentPath)).toBe(false);
    expect(
      fs.readFileSync(path.join(GROUPS_DIR, group.folder, '.agent-instructions', 'CLAUDE.md'), 'utf8'),
    ).not.toContain('learned-rules');
  });

  it('rejects fragment names outside the extension namespace', async () => {
    const { installInstructionFragments } = await import('./claude-md-compose.js');
    for (const name of ['skill-x', 'module-x', 'mcp-x', 'feature-x', 'Bad', 'a/b', '']) {
      expect(() => installInstructionFragments([{ name, render: () => null }])).toThrow(
        /Invalid instruction fragment name/,
      );
    }
  });
});

describe('tool guide fragments', () => {
  it('point at the container path where the agent-runner source is mounted', async () => {
    const { MCP_TOOLS_HOST_SUBPATH, SHARED_MCP_TOOLS_CONTAINER_BASE } = await import('./claude-md-compose.js');
    const hostRelative = path.relative(path.join('container', 'agent-runner', 'src'), MCP_TOOLS_HOST_SUBPATH);
    expect(SHARED_MCP_TOOLS_CONTAINER_BASE).toBe(path.posix.join('/app/src', ...hostRelative.split(path.sep)));
    expect(fs.existsSync(path.join(process.cwd(), MCP_TOOLS_HOST_SUBPATH, 'core.instructions.md'))).toBe(true);
  });
});

describe('tool guide fragments and the group tool allowlist', () => {
  const group = (folder: string) => ({
    id: folder,
    name: folder,
    folder,
    created_at: new Date().toISOString(),
  });

  function moduleFragments(folder: string, mcpTools: string[] | undefined): void {
    fs.mkdirSync(path.join(GROUPS_DIR, folder), { recursive: true });
    storedConfigs.set(folder, {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      ...(mcpTools === undefined ? {} : { mcpTools }),
    });
  }

  function planFragments(folder: string): string[] {
    const body = fs.readFileSync(path.join(GROUPS_DIR, folder, '.agent-instructions', 'CLAUDE.md'), 'utf8');
    return [...body.matchAll(/\.claude-fragments\/module-([\w-]+)\.md/g)].map((match) => match[1]).sort();
  }

  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
  });
  afterEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('include every guide but learning for a group without an allowlist', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    moduleFragments('grp_all', undefined);
    composeGroupClaudeMd(group('grp_all'));
    expect(planFragments('grp_all')).toEqual([
      'agents',
      'cli',
      'core',
      'interactive',
      'panel',
      'scheduling',
      'self-mod',
      'skills-hub',
      'widget-visual-review',
    ]);
  });

  it('include only the guides of modules whose tools the allowlist keeps', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    moduleFragments('grp_some', ['send_message', 'ask_user_question', 'list_tasks']);
    composeGroupClaudeMd(group('grp_some'));
    expect(planFragments('grp_some')).toEqual(['cli', 'core', 'interactive', 'scheduling']);
    const links = fs.readdirSync(path.join(GROUPS_DIR, 'grp_some', '.claude-fragments')).sort();
    expect(links).toEqual(['module-cli.md', 'module-core.md', 'module-interactive.md', 'module-scheduling.md']);
  });

  it('leave out the scheduling guide for a group that has no scheduling tool', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    moduleFragments('grp_chronicle', ['send_message', 'send_file']);
    composeGroupClaudeMd(group('grp_chronicle'));
    expect(planFragments('grp_chronicle')).not.toContain('scheduling');
    expect(planFragments('grp_chronicle')).not.toContain('self-mod');
    expect(planFragments('grp_chronicle')).not.toContain('agents');
    expect(planFragments('grp_chronicle')).not.toContain('skills-hub');
  });

  it('keep only the guide that is not about MCP tools when the allowlist is empty', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    moduleFragments('grp_none', []);
    composeGroupClaudeMd(group('grp_none'));
    expect(planFragments('grp_none')).toEqual(['cli']);
  });

  it('drop a guide again once the allowlist stops naming its tools', async () => {
    const { composeGroupClaudeMd } = await import('./claude-md-compose.js');
    moduleFragments('grp_change', ['create_agent', 'send_message']);
    composeGroupClaudeMd(group('grp_change'));
    expect(planFragments('grp_change')).toContain('agents');
    moduleFragments('grp_change', ['send_message']);
    composeGroupClaudeMd(group('grp_change'));
    expect(planFragments('grp_change')).not.toContain('agents');
    expect(fs.existsSync(path.join(GROUPS_DIR, 'grp_change', '.claude-fragments', 'module-agents.md'))).toBe(false);
  });

  it('plan the same fragments for a proposed configuration', async () => {
    const { planGroupClaudeMd } = await import('./claude-md-compose.js');
    const plan = planGroupClaudeMd(
      { id: 'grp_plan' },
      {
        sourceDir: path.join(GROUPS_DIR, 'grp_plan'),
        mcpServers: {},
        urlPrefetch: false,
        mcpTools: ['install_packages'],
      },
    );
    expect([...plan.fragments.keys()].filter((name) => name.startsWith('module-')).sort()).toEqual([
      'module-cli.md',
      'module-self-mod.md',
    ]);
  });
});
