import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';

import { parseMcpToolModuleToolNames } from '../../../../../src/shared/extension-host/feature-owners.js';

const DIR = import.meta.dir;

function registeredModules(): Record<string, string[]> {
  const barrel = fs.readFileSync(path.join(DIR, 'index.ts'), 'utf8');
  const imports = [...barrel.matchAll(/^import '\.\/([\w-]+)\.js';$/gm)].map((match) => match[1]);
  const script = [
    ...imports.map((name) => `await import(${JSON.stringify(path.join(DIR, `${name}.ts`))});`),
    `const { registeredModuleTools } = await import(${JSON.stringify(path.join(DIR, 'server.ts'))});`,
    'console.log(JSON.stringify(registeredModuleTools()));',
  ].join('\n');
  const run = Bun.spawnSync([process.execPath, '--eval', script], { stderr: 'pipe' });
  if (run.exitCode !== 0) throw new Error(`registry child failed: ${run.stderr.toString()}`);
  return JSON.parse(run.stdout.toString().trim().split('\n').pop() ?? '{}') as Record<string, string[]>;
}

const registry = registeredModules();
const registeredTools = new Set(Object.values(registry).flat());
const guides = fs
  .readdirSync(DIR)
  .filter((file) => file.endsWith('.instructions.md'))
  .map((file) => ({
    module: file.replace(/\.instructions\.md$/, ''),
    text: fs.readFileSync(path.join(DIR, file), 'utf8'),
  }));

const TOOL_VERBS =
  /^(send|list|read|record|deliver|update|create|install|add|schedule|cancel|pause|resume|ask|accept|dismiss|suggest|edit|skill)_/;

function toolNamesIn(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/mcp__nanoclaw__([a-z0-9_]+)/g)) names.add(match[1]);
  for (const match of text.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\(/g)) names.add(match[1]);
  for (const match of text.matchAll(/(?:`|\*\*)([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?:`|\*\*)/g)) {
    if (TOOL_VERBS.test(match[1])) names.add(match[1]);
  }
  return [...names].sort();
}

describe('tool guides', () => {
  it('belong to a registered tool module', () => {
    expect(guides.length).toBeGreaterThan(0);
    for (const { module } of guides) expect(Object.keys(registry)).toContain(module);
  });

  it('name only tools the container registers', () => {
    for (const { module, text } of guides) {
      const unknown = toolNamesIn(text).filter((name) => !registeredTools.has(name));
      expect({ module, unknown }).toEqual({ module, unknown: [] });
    }
  });

  it('name the tools of their own module, so the group allowlist decides whether they apply', () => {
    for (const { module, text } of guides) {
      const own = registry[module];
      if (own.length === 0) continue;
      expect({ module, mentionsOwnTool: own.some((name) => text.includes(name)) }).toEqual({
        module,
        mentionsOwnTool: true,
      });
    }
  });

  it('agree with the tool names the Host reads from their module source', () => {
    for (const { module } of guides) {
      const names = registry[module];
      const source = fs.readFileSync(path.join(DIR, `${module}.ts`), 'utf8');
      expect({ module, names: parseMcpToolModuleToolNames(source).sort() }).toEqual({
        module,
        names: [...names].sort(),
      });
    }
  });

  it('do not point at the removed vault or at paths that no longer exist', () => {
    for (const { module, text } of guides) {
      expect({ module, vault: /onecli/i.test(text) }).toEqual({ module, vault: false });
      expect({ module, oldPath: /groups\/<|\/app\/src\/cli\//.test(text) }).toEqual({ module, oldPath: false });
    }
  });

  it('refer to ncl only through a script that exists', () => {
    const cli = guides.find((guide) => guide.module === 'cli');
    if (!cli) return;
    const script = /bun (\/app\/src\/[\w/.-]+\.ts)/.exec(cli.text)?.[1];
    expect(script).toBeDefined();
    expect(fs.existsSync(path.join(DIR, '..', '..', script!.replace('/app/src/', '')))).toBe(true);
  });
});
