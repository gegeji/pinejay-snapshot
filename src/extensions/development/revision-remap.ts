import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { WorkStore } from './store.js';
import type { ItemStatus, RevisionRewrite, WorkExecution, WorkItem } from './types.js';

type RevisionField = 'revision' | 'verificationRevision';
const FIELDS: RevisionField[] = ['revision', 'verificationRevision'];
const SHA = /^[a-f0-9]{40}$/;
const REVIEW_STATUSES: ItemStatus[] = ['awaiting-verification', 'awaiting-integration', 'follow-up'];
const AUTO_PAIR_MARKER = '# source: auto-pair';

export interface LostRevision {
  from: string;
  items: Array<{ id: string; status: ItemStatus; fields: RevisionField[] }>;
}
export interface PairCandidate {
  sha: string;
  authorTime: string;
  subject: string;
  overlap: string[];
}
export interface InferredPair {
  from: string;
  items: string[];
  confidence: 'high' | 'medium' | 'low' | 'none';
  to: string | null;
  basis: string[];
  candidates: PairCandidate[];
}

type Git = (...args: string[]) => string;
const gitIn =
  (cwd: string): Git =>
  (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 }).trim();
const commitExists = (git: Git, sha: string) => {
  try {
    git('cat-file', '-e', `${sha}^{commit}`);
    return true;
  } catch {
    return false;
  }
};

export function lostRevisions(items: WorkItem[], exists: (sha: string) => boolean): LostRevision[] {
  const byRevision = new Map<string, LostRevision>();
  for (const item of items) {
    if (item.kind === 'mainline' || ['done', 'withdrawn', 'absorbed'].includes(item.status)) continue;
    const fields = new Map<string, RevisionField[]>();
    for (const field of FIELDS) {
      const sha = item[field];
      if (sha && !exists(sha)) fields.set(sha, [...(fields.get(sha) ?? []), field]);
    }
    for (const [sha, recorded] of fields) {
      const lost = byRevision.get(sha) ?? { from: sha, items: [] };
      lost.items.push({ id: item.id, status: item.status, fields: recorded });
      byRevision.set(sha, lost);
    }
  }
  return [...byRevision.values()].sort((a, b) => a.items[0].id.localeCompare(b.items[0].id));
}

export function lostCounts(lost: LostRevision[]) {
  const byStatus: Record<string, number> = {};
  const ids = new Set<string>();
  for (const entry of lost)
    for (const item of entry.items) {
      if (ids.has(item.id)) continue;
      ids.add(item.id);
      byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
    }
  const review = REVIEW_STATUSES.reduce((sum, status) => sum + (byStatus[status] ?? 0), 0);
  return { items: ids.size, revisions: lost.length, reviewStatuses: review, byStatus };
}

/**
 * Mapping lines are `<old> <new>`, full SHAs; `old new` (git filter-repo
 * commit-map) is a header and `#` starts a comment, so commented candidates in
 * a generated map are never applied until a reviewer uncomments them.
 */
export function parseMapping(text: string): {
  pairs: Map<string, string>;
  conflicts: string[];
  source: RevisionRewrite['source'];
  digest: string;
} {
  const pairs = new Map<string, string>();
  const conflicts = new Set<string>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.replace(/#.*/, '').trim();
    if (!line || /^old\s+new$/i.test(line)) return;
    const [from, to, extra] = line.split(/\s+/);
    if (!SHA.test(from ?? '') || !SHA.test(to ?? '') || extra !== undefined)
      throw new Error(`Mapping line ${index + 1} must be two full commit SHAs`);
    if (pairs.has(from) && pairs.get(from) !== to) conflicts.add(from);
    pairs.set(from, to);
  });
  for (const from of conflicts) pairs.delete(from);
  return {
    pairs,
    conflicts: [...conflicts],
    source: text.split(/\r?\n/).some((line) => line.trim() === AUTO_PAIR_MARKER) ? 'auto-pair' : 'mapping-file',
    digest: crypto.createHash('sha256').update(text).digest('hex'),
  };
}

export function assertOutsideCheckout(file: string, root: string): string {
  const resolved = path.resolve(file);
  const directory = fs.realpathSync(path.dirname(resolved));
  const common = (cwd: string) => {
    try {
      return fs.realpathSync(gitIn(cwd)('rev-parse', '--path-format=absolute', '--git-common-dir'));
    } catch {
      return null;
    }
  };
  const own = common(root);
  if (own && common(directory) === own)
    throw new Error(`${file} is inside a checkout of this repository; keep revision maps outside the product Git`);
  return path.join(directory, path.basename(resolved));
}

const inScope = (file: string, scope: string[]) =>
  scope.some((entry) => file === entry || file.startsWith(entry.endsWith('/') ? entry : `${entry}/`));
const pathsIn = (text: string) =>
  text.match(/(?:src|container|docs|scripts|web|architecture|setup)\/[\w./{},-]+/g) ?? [];

interface Commit {
  sha: string;
  time: number;
  subject: string;
  parents: string[];
  message: string;
}
function newCommits(git: Git): Commit[] {
  const out = git('log', '--all', '--format=%H%x1f%at%x1f%P%x1f%s%x1f%B%x1e');
  return out
    .split('\x1e')
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [sha, time, parents, subject, message] = record.split('\x1f');
      return { sha, time: Number(time) * 1000, subject, parents: parents.split(' ').filter(Boolean), message };
    });
}

export function inferPairs(
  lost: LostRevision[],
  items: WorkItem[],
  executions: WorkExecution[],
  git: Git,
  oldGit?: Git,
): InferredPair[] {
  const commits = newCommits(git);
  const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
  const filesOf = new Map<string, string[]>();
  const changed = (sha: string) => {
    if (!filesOf.has(sha)) {
      let files: string[];
      try {
        const parent = bySha.get(sha)?.parents[0];
        const out = parent
          ? git('diff', '--name-only', parent, sha)
          : git('diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha);
        files = out.split('\n').filter(Boolean);
      } catch {
        files = [];
      }
      filesOf.set(sha, files);
    }
    return filesOf.get(sha)!;
  };
  const isAncestor = (ancestor: string, descendant: string) => {
    try {
      git('merge-base', '--is-ancestor', ancestor, descendant);
      return true;
    } catch {
      return false;
    }
  };
  const tip = <T extends { sha: string; time: number }>(list: T[]) => {
    if (list.length < 2) return undefined;
    const newest = [...list].sort((a, b) => b.time - a.time)[0];
    return list.every((other) => other === newest || isAncestor(other.sha, newest.sha)) ? newest : undefined;
  };
  const iso = (time: number) => new Date(time).toISOString();
  const oldCommits = new Map<string, Commit>();
  if (oldGit) for (const commit of newCommits(oldGit)) oldCommits.set(commit.sha, commit);
  const reviewOnly = new Map<string, { ids: string[]; start: number }>();

  const results = lost.map((entry): InferredPair => {
    const ids = entry.items.map((item) => item.id);
    const base = { from: entry.from, items: ids };
    const old = oldCommits.get(entry.from);
    if (old) {
      const same = commits.filter((commit) => commit.subject === old.subject && commit.time === old.time);
      const candidates = same.map((commit) => ({
        sha: commit.sha,
        authorTime: iso(commit.time),
        subject: commit.subject,
        overlap: [],
      }));
      return same.length === 1
        ? {
            ...base,
            confidence: 'high',
            to: same[0].sha,
            basis: ['旧历史中的提交标题与作者时间与新提交完全一致'],
            candidates,
          }
        : {
            ...base,
            confidence: same.length ? 'low' : 'none',
            to: null,
            basis: [`旧历史中同标题同作者时间的新提交有 ${same.length} 个`],
            candidates,
          };
    }
    const reporting = executions.filter(
      (e) => ids.includes(e.itemId) && e.report?.revision === entry.from && e.finishedAt,
    );
    const implementations = reporting.filter((e) => e.role === 'implementation');
    if (!reporting.length)
      return {
        ...base,
        confidence: 'none',
        to: null,
        basis: ['没有任何执行报告记录这个提交，无法确定时间范围'],
        candidates: [],
      };
    if (!implementations.length) {
      reviewOnly.set(entry.from, { ids, start: Math.min(...reporting.map((e) => Date.parse(e.startedAt))) });
      return { ...base, confidence: 'none', to: null, basis: [], candidates: [] };
    }
    const windows = implementations.map((e) => ({ start: Date.parse(e.startedAt), end: Date.parse(e.finishedAt!) }));
    const span = windows.map((w) => `${iso(w.start)}–${iso(w.end)}`).join('、');
    const scope = [
      ...new Set(
        ids.flatMap((id) => [
          ...(items.find((candidate) => candidate.id === id)?.design?.scope ?? []),
          ...reporting.filter((e) => e.itemId === id).flatMap((e) => pathsIn(e.report!.changes.join('\n'))),
        ]),
      ),
    ];
    const reportText = reporting.map((e) =>
      [e.report!.summary, ...e.report!.changes, ...e.report!.evidence].join('\n'),
    );
    const inWindow = (time: number) => windows.some((w) => time >= w.start - 5 * 60_000 && time <= w.end + 2 * 60_000);
    const inner = (time: number) => windows.some((w) => time >= w.start && time <= w.end + 2 * 60_000);
    const candidates = commits
      .filter((commit) => inWindow(commit.time))
      .map((commit) => ({
        sha: commit.sha,
        time: commit.time,
        authorTime: iso(commit.time),
        subject: commit.subject,
        overlap: changed(commit.sha).filter((file) => inScope(file, scope)),
        inner: inner(commit.time),
        mentioned: reportText.some((text) => commit.subject.length > 8 && text.includes(commit.subject)),
        namesItem: ids.some((id) => commit.message.includes(id)),
      }));
    const listed = candidates.map(({ sha, authorTime, subject, overlap }) => ({ sha, authorTime, subject, overlap }));
    if (!candidates.length)
      return { ...base, confidence: 'none', to: null, basis: [`实现执行 ${span} 期间没有新提交`], candidates: [] };
    const scoped = candidates.filter((candidate) => candidate.overlap.length);
    const naming = candidates.filter((candidate) => candidate.namesItem);
    const scopedNaming = scoped.filter((candidate) => candidate.namesItem);
    const mentioned = scoped.filter((candidate) => candidate.mentioned);
    let pick: (typeof candidates)[number] | undefined;
    let rule = '';
    if (scoped.length === 1) [pick, rule] = [scoped[0], `只有它改动了设计范围内的文件`];
    else if (scoped.length > 1 && scopedNaming.length === 1)
      [pick, rule] = [scopedNaming[0], `改动设计范围的 ${scoped.length} 个候选中只有它的提交说明提到事项编号`];
    else if (scoped.length > 1 && tip(scoped))
      [pick, rule] = [
        tip(scoped),
        `改动设计范围的其余 ${scoped.length - 1} 个候选都是它的祖先，报告记录的应是当时最新的提交`,
      ];
    else if (scoped.length > 1 && mentioned.length === 1) [pick, rule] = [mentioned[0], '报告文字提到该提交标题'];
    else if (!scoped.length && naming.length === 1)
      [pick, rule] = [naming[0], '没有候选改动设计范围内的文件，只有它的提交说明提到事项编号'];
    else if (!scoped.length && tip(naming))
      [pick, rule] = [tip(naming), '没有候选改动设计范围内的文件；提到事项编号的候选在同一条提交线上，取最新的'];
    if (!pick)
      return {
        ...base,
        confidence: 'low',
        to: null,
        basis: [
          `实现执行 ${span} 期间有 ${candidates.length} 个新提交，改动设计范围的 ${scoped.length} 个、提交说明提到事项编号的 ${naming.length} 个，无法唯一确定`,
        ],
        candidates: listed,
      };
    const basis = [
      `作者时间 ${pick.authorTime}${pick.inner ? '落在' : '接近'}实现执行 ${span}`,
      `改动设计范围内文件 ${pick.overlap.length} 个${pick.overlap.length ? `：${pick.overlap.slice(0, 5).join('、')}${pick.overlap.length > 5 ? ' 等' : ''}` : ''}`,
      `期间共 ${candidates.length} 个新提交；${rule}`,
      ...(pick.namesItem && !rule.includes('事项编号') ? ['提交说明提到该事项编号'] : []),
    ];
    const high = pick.inner && pick.overlap.length > 0;
    return { ...base, confidence: high ? 'high' : 'medium', to: pick.sha, basis, candidates: listed };
  });

  const second = results.map((pair): InferredPair => {
    const review = reviewOnly.get(pair.from);
    if (!review) return pair;
    const anchors = results.filter(
      (other) => other.to && other.from !== pair.from && other.items.some((id) => review.ids.includes(id)),
    );
    const anchor = anchors.length === 1 ? bySha.get(anchors[0].to!) : undefined;
    if (!anchor)
      return {
        ...pair,
        basis: [
          anchors.length
            ? '只有验收报告记录这个提交，同一事项配上了多个实现提交，无法确定起点'
            : '只有验收报告记录这个提交，同一事项的实现提交没有配上，无法推断',
        ],
      };
    const candidates = commits
      .filter((commit) => commit.time >= anchor.time && commit.time <= review.start + 2 * 60_000)
      .filter((commit) => commit.sha !== anchor.sha && isAncestor(anchor.sha, commit.sha));
    const listed = candidates.map((commit) => ({
      sha: commit.sha,
      authorTime: iso(commit.time),
      subject: commit.subject,
      overlap: [],
    }));
    const pick = candidates.length === 1 ? candidates[0] : tip(candidates);
    const lead = `只有验收报告记录这个提交；验收 ${iso(review.start)} 开始，同一事项的实现提交是 ${anchor.sha.slice(0, 12)}`;
    if (!pick)
      return {
        ...pair,
        confidence: candidates.length ? 'low' : 'none',
        to: null,
        basis: [`${lead}；其后、验收开始前以它为祖先的提交有 ${candidates.length} 个，无法唯一确定`],
        candidates: listed,
      };
    return {
      ...pair,
      confidence: 'medium',
      to: pick.sha,
      basis: [
        lead,
        `${pick.sha.slice(0, 12)}（${iso(pick.time)} ${pick.subject}）以实现提交为祖先，是验收开始前这条线上最新的提交，共 ${candidates.length} 个候选`,
      ],
      candidates: listed,
    };
  });
  const claims = new Map<string, number>();
  for (const pair of second) if (pair.to) claims.set(pair.to, (claims.get(pair.to) ?? 0) + 1);
  return second.map((pair) =>
    pair.to && claims.get(pair.to)! > 1
      ? {
          ...pair,
          confidence: 'low',
          to: null,
          basis: [...pair.basis, `${pair.to} 同时被其他旧提交配上`],
          candidates: pair.candidates.length
            ? pair.candidates
            : [{ sha: pair.to, authorTime: '', subject: '', overlap: [] }],
        }
      : pair,
  );
}

export function formatMapping(pairs: InferredPair[], generatedAt: string): string {
  const describe = (pair: InferredPair) => [
    `#   事项 ${pair.items.join('、')}；置信度 ${pair.confidence}`,
    ...pair.basis.map((line) => `#   依据：${line}`),
  ];
  const section = (title: string, list: InferredPair[], render: (pair: InferredPair) => string[]) =>
    list.length ? ['', `## ${title}（${list.length}）`, ...list.flatMap(render)] : [];
  const accepted = (level: InferredPair['confidence']) => pairs.filter((pair) => pair.to && pair.confidence === level);
  return `${[
    '# 开发事项提交号换算表（待审）',
    AUTO_PAIR_MARKER,
    `# generated: ${generatedAt}`,
    '# 每行“旧 SHA 新 SHA”。只有没注释的行会被应用；审核时删除或注释不认可的行，认可的候选去掉行首 #。',
    'old new',
    ...section('高置信', accepted('high'), (pair) => [...describe(pair), `${pair.from} ${pair.to}`]),
    ...section('中置信', accepted('medium'), (pair) => [...describe(pair), `${pair.from} ${pair.to}`]),
    ...section(
      '冲突：多个候选，需人工选择',
      pairs.filter((pair) => !pair.to && pair.confidence === 'low'),
      (pair) => [
        ...describe(pair),
        ...pair.candidates.map(
          (candidate) =>
            `# ${pair.from} ${candidate.sha}  # ${candidate.authorTime} ${candidate.subject}；范围内文件 ${candidate.overlap.length}`,
        ),
      ],
    ),
    ...section(
      '未配对',
      pairs.filter((pair) => pair.confidence === 'none'),
      (pair) => [...describe(pair), `# ${pair.from} -`],
    ),
  ].join('\n')}\n`;
}

export function remapRevisions(store: WorkStore, root: string, data: Record<string, unknown>) {
  const git = gitIn(root);
  const exists = (sha: string) => commitExists(git, sha);
  const only = Array.isArray(data.items) ? new Set(data.items as string[]) : null;
  const items = store.list({ open: true }).filter((item) => !only || only.has(item.id));
  const lost = lostRevisions(items, exists);
  const source = data.source as
    { mappingFile?: string; autoPair?: { output?: string; oldRepository?: string } } | undefined;
  if (!source) return { counts: lostCounts(lost), lost };
  if (source.autoPair) {
    if (typeof source.autoPair.output !== 'string') throw new Error('autoPair.output is required');
    const output = assertOutsideCheckout(source.autoPair.output, root);
    if (fs.existsSync(output)) throw new Error(`${output} already exists; choose a new file for each generated map`);
    const oldGit = source.autoPair.oldRepository ? gitIn(path.resolve(source.autoPair.oldRepository)) : undefined;
    const pairs = inferPairs(lost, store.list(), store.executions({}), git, oldGit);
    const text = formatMapping(pairs, new Date().toISOString());
    fs.writeFileSync(output, text, { mode: 0o600 });
    const count = (level: InferredPair['confidence'], paired: boolean) =>
      pairs.filter((pair) => pair.confidence === level && !!pair.to === paired).length;
    return {
      output,
      digest: crypto.createHash('sha256').update(text).digest('hex'),
      counts: lostCounts(lost),
      pairs: {
        total: pairs.length,
        high: count('high', true),
        medium: count('medium', true),
        conflicts: count('low', false),
        unpaired: count('none', false),
      },
    };
  }
  if (typeof source.mappingFile !== 'string') throw new Error('source needs mappingFile or autoPair');
  const file = assertOutsideCheckout(source.mappingFile, root);
  const mapping = parseMapping(fs.readFileSync(file, 'utf8'));
  const planned: Array<{
    item: string;
    status: ItemStatus;
    fields: RevisionField[];
    from: string;
    to: string;
    tree: string;
  }> = [];
  const conflicts: Array<{ from: string; reason: string }> = mapping.conflicts.map((from) => ({
    from,
    reason: 'mapped to more than one commit',
  }));
  const unpaired: string[] = [];
  for (const entry of lost) {
    const to = mapping.pairs.get(entry.from);
    if (!to) {
      if (!mapping.conflicts.includes(entry.from)) unpaired.push(entry.from);
      continue;
    }
    if (!exists(to)) {
      conflicts.push({ from: entry.from, reason: `${to} is not a commit in this repository` });
      continue;
    }
    const tree = git('rev-parse', `${to}^{tree}`);
    for (const item of entry.items)
      planned.push({ item: item.id, status: item.status, fields: item.fields, from: entry.from, to, tree });
  }
  const preview = { source: mapping.source, digest: mapping.digest, planned, conflicts, unpaired };
  if (data.apply !== true) return { applied: false, ...preview, counts: lostCounts(lost) };
  if (typeof data.approvedBy !== 'string' || !data.approvedBy.trim())
    throw new Error("approvedBy must quote the user's approval of this mapping");
  if (typeof data.reason !== 'string' || !data.reason.trim()) throw new Error('reason is required');
  const byItem = new Map<string, Array<{ from: string; to: string; tree: string }>>();
  for (const entry of planned) byItem.set(entry.item, [...(byItem.get(entry.item) ?? []), entry]);
  const applied: string[] = [];
  const failed: Array<{ item: string; error: string }> = [];
  for (const [item, rewrites] of byItem)
    try {
      store.rewriteRevisions(
        item,
        rewrites.map(({ from, to, tree }) => ({ from, to, tree })),
        { source: mapping.source, mappingDigest: mapping.digest, approvedBy: data.approvedBy, reason: data.reason },
      );
      applied.push(item);
    } catch (error) {
      failed.push({ item, error: error instanceof Error ? error.message : String(error) });
    }
  const after = lostRevisions(
    store.list({ open: true }).filter((item) => !only || only.has(item.id)),
    exists,
  );
  return { applied: true, ...preview, items: applied, failed, counts: lostCounts(after) };
}
