export interface SkillHistoryEntry {
  v: number;
  ts: string;
  session: string;
  reason: string;
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  created_by: 'review_fork' | 'user' | null;
  created_at: string;
  version: number;
  history: SkillHistoryEntry[];
}

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;

export function parseSkillFrontmatter(md: string): { frontmatter: SkillFrontmatter; body: string; valid: boolean } {
  const m = md.match(FRONTMATTER_RE);
  if (!m) {
    return {
      frontmatter: {
        name: '',
        description: '',
        created_by: null,
        created_at: '',
        version: 0,
        history: [],
      },
      body: md,
      valid: false,
    };
  }
  const [, yaml, bodyRaw] = m;
  const body = bodyRaw.startsWith('\n') ? bodyRaw.slice(1) : bodyRaw;
  const lines = yaml.split('\n');
  const fm: SkillFrontmatter = {
    name: '',
    description: '',
    created_by: null,
    created_at: '',
    version: 0,
    history: [],
  };
  let inHistory = false;
  for (const line of lines) {
    if (line.startsWith('history:')) {
      inHistory = true;
      continue;
    }
    if (inHistory && line.match(/^\s+-\s+\{/)) {
      const inner = line.replace(/^\s+-\s+\{(.*)\}\s*$/, '$1');
      const entry: Partial<SkillHistoryEntry> = {};
      for (const pair of splitFlowPairs(inner)) {
        const [k, v] = pair.split(/:\s+/, 2).map((s) => s.trim());
        if (k === 'v') entry.v = Number(v);
        else if (k === 'ts') entry.ts = stripQuotes(v);
        else if (k === 'session') entry.session = stripQuotes(v);
        else if (k === 'reason') entry.reason = stripQuotes(v);
      }
      if (entry.v != null && entry.ts && entry.session && entry.reason) {
        fm.history.push(entry as SkillHistoryEntry);
      }
      continue;
    }
    if (inHistory && !line.trim()) continue;
    inHistory = false;
    const [k, ...rest] = line.split(':');
    const v = rest.join(':').trim();
    if (k === 'name') fm.name = stripQuotes(v);
    else if (k === 'description') fm.description = stripQuotes(v);
    else if (k === 'created_by') {
      const owner = stripQuotes(v);
      fm.created_by = owner === 'user' || owner === 'review_fork' ? owner : null;
    } else if (k === 'created_at') fm.created_at = stripQuotes(v);
    else if (k === 'version') fm.version = Number(v) || 0;
  }
  return { frontmatter: fm, body, valid: true };
}

export function serializeSkillFrontmatter(fm: SkillFrontmatter, body: string): string {
  if (fm.created_by === null) {
    throw new Error('created_by is unknown — a writer must choose review_fork or user before serializing');
  }
  for (const [field, value] of [
    ['name', fm.name],
    ['description', fm.description],
  ] as const) {
    if (value.includes('\n') || value.includes('\r')) {
      throw new Error(`${field} contains newline — frontmatter is a flat unquoted scalar and cannot represent it`);
    }
  }
  for (const h of fm.history) {
    if (h.reason.includes('\n') || h.reason.includes('\r')) {
      throw new Error(`history reason for v${h.v} contains newline — flow-style YAML cannot represent it`);
    }
  }
  const historyLines = fm.history
    .map((h) => `  - {v: ${h.v}, ts: ${h.ts}, session: ${h.session}, reason: "${escape(h.reason)}"}`)
    .join('\n');
  return `---
name: ${fm.name}
description: ${fm.description}
created_by: ${fm.created_by}
created_at: ${fm.created_at}
version: ${fm.version}
history:
${historyLines}
---
${body}`;
}

export function bumpVersion(
  current: SkillFrontmatter,
  args: { description: string; session: string; reason: string; now: string },
): SkillFrontmatter {
  const nextV = current.version + 1;
  return {
    name: current.name,
    description: args.description,
    created_by: current.created_by,
    created_at: current.version === 0 ? args.now : current.created_at,
    version: nextV,
    history: [...current.history, { v: nextV, ts: args.now, session: args.session, reason: args.reason }],
  };
}

function stripQuotes(s: string): string {
  return s.replace(/^"|"$/g, '').replace(/\\"/g, '"');
}

function escape(s: string): string {
  return s.replace(/"/g, '\\"');
}

function splitFlowPairs(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuote = false;
  for (const ch of s) {
    if (ch === '"') inQuote = !inQuote;
    if (ch === ',' && !inQuote) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
