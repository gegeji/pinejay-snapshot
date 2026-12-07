import fs from 'fs';
import path from 'path';

import { ownerEnabled } from '../contracts/shared/extension-features.js';

const MCP_TOOLS_DIR = path.join('container', 'agent-runner', 'src', 'shared', 'mcp-tools');
const SKILLS_DIR = path.join('container', 'skills');

export function parseMcpToolModuleOwner(source: string, module: string): string | null | undefined {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  const call = new RegExp(`registerModuleTools\\(\\s*'${escapeRegExp(module)}'\\s*,\\s*(null|'([^']+)')\\s*[,)]`).exec(
    code,
  );
  if (!call) return undefined;
  return call[1] === 'null' ? null : call[2];
}

export function parseSkillOwner(markdown: string): string | null {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!block) return null;
  for (const key of block[1].matchAll(/^([A-Za-z_-]+):/gm)) {
    if (key[1] !== 'extension' && /^(ext|owner)/i.test(key[1])) {
      throw new Error(`Unknown SKILL.md front matter key "${key[1]}"; the owning extension is declared as "extension"`);
    }
  }
  const entry = /^extension:[ \t]*(\S+)[ \t]*$/m.exec(block[1]);
  return entry ? entry[1].replace(/^(['"])(.*)\1$/, '$2') : null;
}

export function mcpToolModuleOwner(module: string): string | null {
  const file = path.join(process.cwd(), MCP_TOOLS_DIR, `${module}.ts`);
  let source: string;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`MCP tool module ${module} has no source file to read its owner from: ${file}`, { cause: error });
  }
  const owner = parseMcpToolModuleOwner(source, module);
  if (owner === undefined) throw new Error(`MCP tool module ${module} does not declare an owner in ${file}`);
  return owner;
}

export function parseMcpToolModuleToolNames(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  const definition = /\b(?:tool:\s*\{|defineTool\(\s*\{|forward\(\s*(?:'[^']*',\s*)?\{)\s*name:\s*'([^']+)'/g;
  return [...code.matchAll(definition)].map((match) => match[1]);
}

export function parseMcpToolModuleFollows(source: string): Record<string, string> {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  const definition = /\b(?:tool:\s*\{|defineTool\(\s*\{|forward\(\s*(?:'[^']*',\s*)?\{)\s*name:\s*'([^']+)'/g;
  const starts = [...code.matchAll(definition)];
  const follows: Record<string, string> = {};
  starts.forEach((start, index) => {
    const body = code.slice(start.index + start[0].length, starts[index + 1]?.index ?? code.length);
    const followed = /\bfollows:\s*'([^']+)'/.exec(body);
    if (followed) follows[start[1]] = followed[1];
  });
  return follows;
}

export function mcpToolModuleCallable(module: string, mcpTools: readonly string[] | undefined): boolean {
  if (mcpTools === undefined) return true;
  const file = path.join(process.cwd(), MCP_TOOLS_DIR, `${module}.ts`);
  let source: string;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`MCP tool module ${module} has no source file to read its tools from: ${file}`, { cause: error });
  }
  const names = parseMcpToolModuleToolNames(source);
  const follows = parseMcpToolModuleFollows(source);
  return (
    names.length === 0 ||
    names.some((name) => mcpTools.includes(name) || (follows[name] !== undefined && mcpTools.includes(follows[name])))
  );
}

export interface McpToolCatalog {
  names: ReadonlySet<string>;
  follows: Readonly<Record<string, string>>;
}

export function mcpToolCatalog(dir: string = path.join(process.cwd(), MCP_TOOLS_DIR)): McpToolCatalog {
  const names = new Set<string>();
  const follows: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith('.ts') || entry.includes('.test.')) continue;
    const source = fs.readFileSync(path.join(dir, entry), 'utf8');
    if (!/\bregisterModuleTools\(/.test(source)) continue;
    for (const name of parseMcpToolModuleToolNames(source)) names.add(name);
    Object.assign(follows, parseMcpToolModuleFollows(source));
  }
  return { names, follows };
}

const NANOCLAW_TOOL_PREFIX = 'mcp__nanoclaw__';

export function mentionedMcpToolNames(text: string, registered: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  for (const [token] of text.matchAll(/[A-Za-z][A-Za-z0-9_]*/g)) {
    const name = token.startsWith(NANOCLAW_TOOL_PREFIX) ? token.slice(NANOCLAW_TOOL_PREFIX.length) : token;
    if (registered.has(name)) found.add(name);
  }
  return [...found].sort();
}

export function grantedMcpToolNames(mcpTools: readonly string[], catalog: McpToolCatalog): Set<string> {
  const granted = new Set(mcpTools);
  for (const [tool, followed] of Object.entries(catalog.follows)) {
    if (granted.has(followed)) granted.add(tool);
  }
  return granted;
}

export function mcpToolModuleEnabled(module: string, disabled: readonly string[]): boolean {
  return ownerEnabled(mcpToolModuleOwner(module), disabled);
}

export function containerSkillOwner(skill: string): string | null {
  const dir = path.join(process.cwd(), SKILLS_DIR, skill);
  if (!fs.existsSync(dir)) return null;
  const file = path.join(dir, 'SKILL.md');
  let markdown: string;
  try {
    markdown = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`Shared skill ${skill} has no readable SKILL.md to read its owner from: ${file}`, { cause: error });
  }
  return parseSkillOwner(markdown);
}

export function containerSkillEnabled(skill: string, disabled: readonly string[]): boolean {
  return ownerEnabled(containerSkillOwner(skill), disabled);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
