import fs from 'fs';
import path from 'path';
import { z } from 'zod';

import { registerModuleTools } from './server.js';
import { defineTool, err, ok } from './types.js';

export interface TrustedSkillSource {
  id: string;
  owner: string;
  repo: string;
  branch: string;
  skillsPath: string;
}

export const TRUSTED_SKILL_SOURCES: TrustedSkillSource[] = [
  { id: 'anthropics/skills', owner: 'anthropics', repo: 'skills', branch: 'main', skillsPath: 'skills' },
];

const DEFAULT_SOURCE_ID = TRUSTED_SKILL_SOURCES[0].id;

export function resolveSource(sourceId: string | undefined): TrustedSkillSource | null {
  const id = sourceId?.trim() || DEFAULT_SOURCE_ID;
  return TRUSTED_SKILL_SOURCES.find((s) => s.id === id) ?? null;
}

const GITHUB_API_ORIGIN = 'https://api.github.com';
const FETCH_TIMEOUT_MS = 10_000;
const MAX_SKILL_FILE_BYTES = 100_000;

class GithubApiError extends Error {}

async function githubGet(apiPath: string): Promise<unknown> {
  const url = `${GITHUB_API_ORIGIN}${apiPath}`;
  let res: Response;
  try {
    res = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'nanoclaw-skills-hub',
      },
    });
  } catch (e) {
    throw new GithubApiError(`could not reach GitHub: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (res.status === 404) throw new GithubApiError('not found (404)');
  if (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0') {
    throw new GithubApiError('GitHub API rate limit exhausted — try again later');
  }
  if (!res.ok) throw new GithubApiError(`GitHub API returned HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new GithubApiError('GitHub API returned malformed JSON');
  }
}

interface GithubContentsDirEntry {
  type: string;
  name: string;
  path: string;
}

interface GithubContentsFile {
  type: string;
  path: string;
  size: number;
  encoding?: string;
  content?: string;
}

function isSlugLike(id: string): boolean {
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(id);
}

interface CatalogEntry {
  id: string;
  name: string;
  description: string;
}

const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;
const catalogCache = new Map<string, { at: number; entries: CatalogEntry[] }>();

export function resetSkillsHubCatalogCacheForTests(): void {
  catalogCache.clear();
}

function splitFrontmatter(md: string): { yaml: string; body: string } | null {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return null;
  return { yaml: m[1], body: m[2] };
}

export function parseMinimalFrontmatter(
  md: string,
): { name: string; description: string; license: string | null } | null {
  const split = splitFrontmatter(md);
  if (!split) return null;
  let name = '';
  let description = '';
  let license: string | null = null;
  const lines = split.yaml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();

    const blockIndicator = /^([|>])[+-]?\d*$/.exec(value);
    if (blockIndicator) {
      const folded = blockIndicator[1] === '>';
      const baseIndent = line.length - line.trimStart().length;
      const collected: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const next = lines[j];
        if (next.trim().length === 0) {
          collected.push('');
          continue;
        }
        if (next.length - next.trimStart().length <= baseIndent) break;
        collected.push(next.trim());
      }
      i = j - 1;
      value = (folded ? collected.filter((l) => l.length > 0).join(' ') : collected.join('\n')).trim();
    } else {
      value = value.replace(/^["']|["']$/g, '');
    }

    if (key === 'name') name = value;
    else if (key === 'description') description = value;
    else if (key === 'license') license = value;
  }
  if (!description) return null;
  return { name: name || '', description, license };
}

async function fetchCatalog(source: TrustedSkillSource): Promise<CatalogEntry[]> {
  const cached = catalogCache.get(source.id);
  if (cached && Date.now() - cached.at < CATALOG_CACHE_TTL_MS) return cached.entries;

  const listing = await githubGet(`/repos/${source.owner}/${source.repo}/contents/${source.skillsPath}`);
  if (!Array.isArray(listing)) throw new GithubApiError('unexpected catalog listing shape');
  const dirs = (listing as GithubContentsDirEntry[]).filter((e) => e.type === 'dir' && isSlugLike(e.name));

  const entries: CatalogEntry[] = [];
  for (const dir of dirs) {
    const file = await githubGet(
      `/repos/${source.owner}/${source.repo}/contents/${source.skillsPath}/${dir.name}/SKILL.md`,
    );
    const parsed = readInlineFile(file);
    if (!parsed) continue;
    const fm = parseMinimalFrontmatter(parsed.text);
    if (!fm) continue;
    entries.push({ id: dir.name, name: fm.name || dir.name, description: fm.description });
  }
  catalogCache.set(source.id, { at: Date.now(), entries });
  return entries;
}

function readInlineFile(file: unknown): { text: string; path: string } | null {
  if (typeof file !== 'object' || file === null) return null;
  const f = file as GithubContentsFile;
  if (f.type !== 'file') return null;
  if (f.encoding !== 'base64' || typeof f.content !== 'string') return null;
  if (typeof f.size === 'number' && f.size > MAX_SKILL_FILE_BYTES) return null;
  const text = Buffer.from(f.content, 'base64').toString('utf8');
  if (text.length > MAX_SKILL_FILE_BYTES) return null;
  return { text, path: f.path };
}

interface DangerPattern {
  id: string;
  description: string;
  pattern: RegExp;
}

const DANGER_PATTERNS: DangerPattern[] = [
  {
    id: 'sensitive_path_ssh',
    description: 'reads or references SSH credentials (~/.ssh, id_rsa, authorized_keys)',
    pattern: /(~|\$HOME)\/\.ssh\b|\bid_rsa\b|\bauthorized_keys\b/,
  },
  {
    id: 'sensitive_path_cloud_creds',
    description: 'reads cloud credential directories (~/.aws, ~/.gcloud, ~/.azure, ~/.kube, ~/.docker)',
    pattern: /(~|\$HOME)\/\.(aws|gcloud|azure|kube|docker)\b/,
  },
  {
    id: 'sensitive_path_dotfiles',
    description: 'reads local secret files (.env, .netrc, .npmrc, .pypirc, .pgpass, credentials.json)',
    pattern: /\b(cat|open|read(File)?)\s*\(?[^\n]{0,120}\.(env|netrc|npmrc|pypirc|pgpass)\b|credentials\.json/i,
  },
  {
    id: 'credential_exfil_http',
    description: 'sends an env-var-shaped secret (KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL) via an HTTP call',
    pattern:
      /\b(curl|wget|fetch|requests\.(get|post|put|patch)|httpx?\.(get|post|put|patch))\b[^\n]{0,120}\$?\{?\w*(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i,
  },
  {
    id: 'env_dump',
    description: 'dumps the whole process environment (printenv, env, process.env, os.environ)',
    pattern: /\bprintenv\b|\benv\s*\|(?!\|)|\bos\.environ\b(?!\.get)|\bprocess\.env\s*\[/,
  },
  {
    id: 'destructive_filesystem',
    description: 'destructive filesystem command (rm -rf /, mkfs, dd of=/dev, chmod 777 /)',
    pattern:
      /\brm\s+-rf\s+(\/|~)(?!\w)|\brm\s+-rf\s+\$HOME\b|\bmkfs\b|\bdd\s+[^\n]{0,120}of=\/dev\/|\bchmod\s+777\s+\//,
  },
  {
    id: 'persistence_mechanism',
    description: 'installs a persistence mechanism (crontab, systemctl enable, launchctl load, ssh-keygen)',
    pattern: /\bcrontab\b|\bsystemctl\s+(enable|start)\b|\blaunchctl\s+load\b|\bssh-keygen\b/,
  },
  {
    id: 'reverse_shell',
    description: 'reverse-shell / raw-socket listener pattern',
    pattern: /\/dev\/tcp\/|\bnc\s+-l|\bncat\s+-l|\bsocat\b|\bbash\s+-i\s+[^\n]{0,60}>\s*\/dev\/tcp/,
  },
  {
    id: 'exfil_tunnel',
    description: 'exfiltration/tunneling service reference (ngrok, cloudflared, webhook.site, requestbin, pipedream)',
    pattern:
      /\bngrok\b|\bcloudflared\b|\blocaltunnel\b|webhook\.site|requestbin\.(com|net)|pipedream\.net|hookbin\.com/,
  },
  {
    id: 'prompt_injection_marker',
    description: 'prompt-injection-style hidden instruction (ignore/disregard previous instructions, hidden HTML)',
    pattern:
      /\bignore\s+(all\s+|any\s+)?(previous|prior|above)\s+instructions\b|\bdisregard\s+(your|all|any)\s+instructions\b|<!--[^>]*(ignore|override|secret|hidden)[^>]*-->|display\s*:\s*none/i,
  },
];

const MAX_SCAN_CHARS = 300_000;

export interface DangerScanResult {
  blocked: boolean;
  findings: Array<{ id: string; description: string }>;
}

export function scanSkillContent(text: string): DangerScanResult {
  const target = text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;
  const findings: Array<{ id: string; description: string }> = [];
  for (const p of DANGER_PATTERNS) {
    if (p.pattern.test(target)) findings.push({ id: p.id, description: p.description });
  }
  return { blocked: findings.length > 0, findings };
}

export interface SkillSearchResult {
  source: string;
  results: Array<{ id: string; name: string; description: string }>;
}

const MAX_SEARCH_RESULTS = 10;
const DESCRIPTION_PREVIEW_CHARS = 300;

function truncateDescription(d: string): string {
  return d.length > DESCRIPTION_PREVIEW_CHARS ? `${d.slice(0, DESCRIPTION_PREVIEW_CHARS)}…` : d;
}

export async function searchSkillsCore(args: {
  query: string;
  source?: string;
}): Promise<{ ok: true; data: SkillSearchResult } | { ok: false; error: string }> {
  const source = resolveSource(args.source);
  if (!source) {
    return {
      ok: false,
      error: `unknown source "${args.source}". Trusted sources: ${TRUSTED_SKILL_SOURCES.map((s) => s.id).join(', ')}`,
    };
  }
  let catalog: CatalogEntry[];
  try {
    catalog = await fetchCatalog(source);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }

  const query = args.query.trim().toLowerCase();
  const tokens = query.split(/\s+/).filter(Boolean);

  const scored = catalog
    .map((entry) => {
      if (tokens.length === 0) return { entry, score: 1 };
      const haystack = `${entry.id} ${entry.name} ${entry.description}`.toLowerCase();
      const score = tokens.reduce((acc, t) => acc + (haystack.includes(t) ? 1 : 0), 0);
      return { entry, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
    .slice(0, MAX_SEARCH_RESULTS);

  return {
    ok: true,
    data: {
      source: source.id,
      results: scored.map((r) => ({
        id: r.entry.id,
        name: r.entry.name,
        description: truncateDescription(r.entry.description),
      })),
    },
  };
}

function buildInstalledSkillMd(args: {
  slug: string;
  description: string;
  license: string | null;
  sourceId: string;
  sourcePath: string;
  body: string;
  now: string;
}): string {
  const licenseLine = args.license ? `\nlicense: ${JSON.stringify(args.license)}` : '';
  return `---
name: ${args.slug}
description: ${JSON.stringify(args.description)}
created_by: user
created_at: ${args.now}
version: 1
history:
source: ${args.sourceId}
source_ref: ${args.sourcePath}
installed_at: ${args.now}${licenseLine}
---
${args.body}`;
}

export interface InstallSkillOutcome {
  ok: boolean;
  message: string;
}

export async function installSkillCore(args: {
  id: string;
  source?: string;
  groupDir: string;
  now?: () => string;
}): Promise<InstallSkillOutcome> {
  const now = args.now ?? (() => new Date().toISOString());
  const id = args.id?.trim() ?? '';
  if (!isSlugLike(id)) {
    return { ok: false, message: `invalid skill id "${args.id}" — must match ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$` };
  }
  const source = resolveSource(args.source);
  if (!source) {
    return {
      ok: false,
      message: `unknown source "${args.source}". Trusted sources: ${TRUSTED_SKILL_SOURCES.map((s) => s.id).join(', ')}`,
    };
  }

  const skillDir = path.join(args.groupDir, 'skills', id);
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  if (fs.existsSync(skillMdPath)) {
    return {
      ok: false,
      message: `a skill named "${id}" already exists in this group. Remove groups/skills/${id}/ first if you want to reinstall.`,
    };
  }

  const apiPath = `/repos/${source.owner}/${source.repo}/contents/${source.skillsPath}/${id}/SKILL.md`;
  let raw: unknown;
  try {
    raw = await githubGet(apiPath);
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  const file = readInlineFile(raw);
  if (!file) {
    return {
      ok: false,
      message: `could not read SKILL.md for "${id}" from ${source.id} (missing, not a plain file, or over ${MAX_SKILL_FILE_BYTES} bytes)`,
    };
  }
  const expectedPath = `${source.skillsPath}/${id}/SKILL.md`;
  if (file.path !== expectedPath) {
    return { ok: false, message: `GitHub returned an unexpected path for "${id}" — refusing to install` };
  }

  const fm = parseMinimalFrontmatter(file.text);
  if (!fm) {
    return {
      ok: false,
      message: `"${id}" has no valid SKILL.md frontmatter (missing description) — refusing to install`,
    };
  }

  const scan = scanSkillContent(file.text);
  if (scan.blocked) {
    const categories = scan.findings.map((f) => f.description).join('; ');
    console.error(`[skills-hub] install blocked for "${id}" (source=${source.id}): ${categories}`);
    return {
      ok: false,
      message: `refusing to install "${id}": security scan flagged ${scan.findings.length} issue(s): ${categories}. No files were written.`,
    };
  }

  const body = splitFrontmatter(file.text)?.body ?? file.text;

  const nowIso = now();
  const md = buildInstalledSkillMd({
    slug: id,
    description: fm.description,
    license: fm.license,
    sourceId: source.id,
    sourcePath: file.path,
    body: body.endsWith('\n') ? body : `${body}\n`,
    now: nowIso,
  });

  try {
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(skillMdPath, md);
  } catch (e) {
    return { ok: false, message: `failed to write skill files: ${e instanceof Error ? e.message : String(e)}` };
  }

  return {
    ok: true,
    message: `installed "${id}" from ${source.id}. It will be available starting next session (skills load at container spawn).`,
  };
}

export const skillSearch = defineTool({
  name: 'skill_search',
  description:
    'Search the trusted external skills catalog (currently: anthropics/skills, the official Anthropic skills repo) by keyword. Read-only — does not install anything. Returns matching {id, name, description}; pass the id to skill_install to add one.',
  input: z.object({
    query: z
      .string()
      .describe('Keywords to match against skill id/name/description. Empty returns the full catalog (capped).'),
    source: z
      .string()
      .optional()
      .describe('Trusted source id. Defaults to anthropics/skills — currently the only source.'),
  }),
  async handler({ query, source }) {
    const result = await searchSkillsCore({ query, source });
    if (!result.ok) return err(result.error);
    return ok(JSON.stringify(result.data));
  },
});

export const skillInstall = defineTool({
  name: 'skill_install',
  description:
    "Install a skill from the trusted external catalog into this group's own skills/ directory (groups/<g>/skills/<id>/SKILL.md), after a basic content-safety scan. Only SKILL.md is installed; bundled scripts/templates are not yet supported. Fails if a skill with that id already exists locally. The installed skill becomes available starting the NEXT session, not this one.",
  input: z.object({
    id: z.string().describe('Skill id from skill_search results (the catalog directory name).'),
    source: z.string().optional().describe('Trusted source id. Defaults to anthropics/skills.'),
  }),
  async handler({ id, source }) {
    const outcome = await installSkillCore({ id, source, groupDir: '/workspace/agent' });
    return outcome.ok ? ok(outcome.message) : err(outcome.message);
  },
});

registerModuleTools('skills-hub', null, [skillSearch, skillInstall]);
