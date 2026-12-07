#!/usr/bin/env bun
import fs from 'fs';
import path from 'path';
import {
  parseSkillFrontmatter,
  serializeSkillFrontmatter,
  bumpVersion,
  type SkillFrontmatter,
} from '../review/skill-frontmatter.js';

const SLUG_RE = /^[a-z0-9-]+$/;

const DEFAULT_ROOT = '/workspace/agent/skills';

export interface SaveSkillArgs {
  root?: string;
  slug: string;
  description: string;
  body: string;
  reason: string;
  session?: string;
  now?: string;
}

export interface SaveSkillResult {
  ok: boolean;
  message: string;
  version?: number;
}

export function saveSkill(args: SaveSkillArgs): SaveSkillResult {
  const { slug, description, body, reason } = args;
  if (!SLUG_RE.test(slug)) {
    return { ok: false, message: `error: slug must match ^[a-z0-9-]+$ (got: ${slug})` };
  }
  if (!description.trim()) return { ok: false, message: 'error: description is required' };
  if (description.includes('\n')) return { ok: false, message: 'error: description must be a single line' };
  if (!body.trim()) return { ok: false, message: 'error: body is required' };
  if (!reason.trim()) return { ok: false, message: 'error: reason is required' };

  const root = args.root ?? DEFAULT_ROOT;
  const dir = path.join(root, slug);
  const skillPath = path.join(dir, 'SKILL.md');
  const session = args.session ?? process.env.NANOCLAW_SESSION_ID ?? 'unknown-session';
  const now = args.now ?? new Date().toISOString();

  let currentMd = '';
  try {
    currentMd = fs.readFileSync(skillPath, 'utf8');
  } catch {}
  const { frontmatter: currentFm } = parseSkillFrontmatter(currentMd);

  if (currentFm.version >= 1) {
    try {
      const historyDir = path.join(dir, '.history');
      fs.mkdirSync(historyDir, { recursive: true });
      fs.writeFileSync(path.join(historyDir, `v${currentFm.version}.md`), currentMd);
    } catch (err) {
      return { ok: false, message: `error: .history write failed: ${(err as Error).message}` };
    }
  }

  const baseFm: SkillFrontmatter =
    currentFm.version === 0
      ? { name: slug, description: '', created_by: 'user', created_at: '', version: 0, history: [] }
      : { ...currentFm, name: slug, created_by: currentFm.created_by ?? 'user' };

  let newMd: string;
  try {
    const nextFm = bumpVersion(baseFm, { description, session, reason, now });
    newMd = serializeSkillFrontmatter(nextFm, body.endsWith('\n') ? body : body + '\n');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(skillPath, newMd);
    return { ok: true, message: `saved skills/${slug} (v${nextFm.version})`, version: nextFm.version };
  } catch (err) {
    return { ok: false, message: `error: ${(err as Error).message}` };
  }
}

export interface ListedSkill {
  slug: string;
  description: string;
  created_by: string;
  created_at: string;
  version: number;
}

export function listSkills(root: string = DEFAULT_ROOT): ListedSkill[] {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(root).sort();
  } catch {
    return [];
  }
  const skills: ListedSkill[] = [];
  for (const slug of entries) {
    let md: string;
    try {
      md = fs.readFileSync(path.join(root, slug, 'SKILL.md'), 'utf8');
    } catch {
      continue;
    }
    const { frontmatter } = parseSkillFrontmatter(md);
    skills.push({
      slug,
      description: frontmatter.description,
      created_by: frontmatter.created_by ?? 'unmanaged',
      created_at: frontmatter.created_at,
      version: frontmatter.version,
    });
  }
  return skills;
}

function parseFlags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      out[a.slice(2)] = argv[i + 1] ?? '';
      i++;
    }
  }
  return out;
}

function main(): void {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (cmd === 'save') {
    const flags = parseFlags(argv.slice(1));
    if (!flags.slug || !flags.description || !flags['body-file'] || !flags.reason) {
      process.stderr.write(
        'usage: save-skill save --slug <slug> --description <text> --body-file <path> --reason <text> [--root <dir>]\n',
      );
      process.exit(2);
    }
    let body: string;
    try {
      body = fs.readFileSync(flags['body-file'], 'utf8');
    } catch (err) {
      process.stderr.write(`error: cannot read --body-file ${flags['body-file']}: ${(err as Error).message}\n`);
      process.exit(1);
    }
    const result = saveSkill({
      root: flags.root || undefined,
      slug: flags.slug,
      description: flags.description,
      body,
      reason: flags.reason,
    });
    process.stdout.write(result.message + '\n');
    process.exit(result.ok ? 0 : 1);
  } else if (cmd === 'list') {
    const flags = parseFlags(argv.slice(1));
    const skills = listSkills(flags.root || DEFAULT_ROOT);
    process.stdout.write(JSON.stringify({ skills }) + '\n');
    process.exit(0);
  } else {
    process.stderr.write('usage: save-skill <save|list> ...\n');
    process.exit(2);
  }
}

if (import.meta.main) {
  main();
}
