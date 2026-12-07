import { execFileSync } from 'node:child_process';
import type { MainMatch } from '../../../extensions/development/stages.js';

const BUFFER = 1024 * 1024 * 1024;

export interface Landing {
  match: Exclude<MainMatch, null>;
  commit: string;
}

export class MainIndex {
  private patches: Map<string, string[]> | null = null;
  private position = new Map<string, number>();
  private readonly cache = new Map<string, Landing | null>();

  constructor(
    private readonly root: string,
    private readonly ref: string,
    private readonly since: string,
  ) {}

  match(revision: string): MainMatch {
    return this.landing(revision)?.match ?? null;
  }

  landing(revision: string): Landing | null {
    const known = this.cache.get(revision);
    if (known !== undefined) return known;
    const found = this.find(revision);
    this.cache.set(revision, found);
    return found;
  }

  private find(revision: string): Landing | null {
    if (!this.ok(['cat-file', '-e', `${revision}^{commit}`])) return null;
    if (this.ok(['merge-base', '--is-ancestor', revision, this.ref]))
      return this.checked('ancestor', [this.entry(revision)]);
    if (!this.ok(['merge-base', this.ref, revision])) return null;
    const base = this.git(['merge-base', this.ref, revision]).trim();
    const tree = this.git(['rev-parse', `${revision}^{tree}`]).trim();
    const after = this.git(['log', '--format=%H %T', `${base}..${this.ref}`])
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ') as [string, string]);
    if (
      tree === this.git(['rev-parse', `${base}^{tree}`]).trim() &&
      this.git(['rev-list', `${base}..${revision}`]).trim()
    )
      return this.checked('tree', [base]);
    if (!after.length) return null;
    const sameTree = after.find(([, candidate]) => candidate === tree);
    if (sameTree) return this.checked('tree', [sameTree[0]]);
    const entered = new Set(after.map(([commit]) => commit));
    const landed = (id: string | null) =>
      id
        ? this.mainPatches()
            .get(id)
            ?.find((commit) => entered.has(commit))
        : undefined;
    const squash = landed(this.patchId(this.git(['diff', '--full-index', base, revision])));
    if (squash) return this.checked('patch', [squash]);
    const own = this.patchIds(['log', '-p', '--no-merges', '--full-index', `${base}..${revision}`]);
    if (!own.length) return null;
    const commits = own.map(landed);
    if (commits.some((commit) => !commit)) return null;
    return this.checked('patch', commits as string[]);
  }

  private checked(match: Landing['match'], commits: string[]): Landing {
    this.mainPatches();
    const newest = [...commits].sort((a, b) => this.at(a) - this.at(b))[0];
    return { match: commits.some((commit) => this.reverted(commit)) ? 'reverted' : match, commit: newest };
  }

  private entry(revision: string): string {
    const chain = this.git(['rev-list', '--first-parent', '--ancestry-path', `${revision}..${this.ref}`])
      .split('\n')
      .filter(Boolean);
    const oldest = chain.at(-1);
    if (!oldest) return revision;
    return this.git(['rev-parse', `${oldest}^1`]).trim() === revision ? revision : oldest;
  }

  private reverted(commit: string): boolean {
    if (!this.ok(['rev-parse', '--verify', '--quiet', `${commit}^1`])) return false;
    const forward = this.patchId(this.git(['diff', '--full-index', `${commit}^1`, commit]));
    const reverse = this.patchId(this.git(['diff', '--full-index', commit, `${commit}^1`]));
    if (!forward || !reverse) return false;
    const newest = (id: string) =>
      Math.min(...(this.mainPatches().get(id) ?? []).map((candidate) => this.at(candidate)));
    const undone = newest(reverse);
    return undone < this.at(commit) && undone < newest(forward);
  }

  private at(commit: string): number {
    return this.position.get(commit) ?? Number.POSITIVE_INFINITY;
  }

  private mainPatches(): Map<string, string[]> {
    if (this.patches) return this.patches;
    const pairs = this.patchPairs([
      'log',
      '--first-parent',
      '--diff-merges=first-parent',
      '--full-index',
      '-p',
      `--since=${this.since}`,
      this.ref,
    ]);
    this.patches = new Map();
    pairs.forEach(([id, commit], index) => {
      if (!this.position.has(commit)) this.position.set(commit, index);
      this.patches!.set(id, [...(this.patches!.get(id) ?? []), commit]);
    });
    return this.patches;
  }

  private patchIds(args: string[]): string[] {
    return this.patchPairs(args).map(([id]) => id);
  }

  private patchPairs(args: string[]): Array<[string, string]> {
    const out = execFileSync('git', ['patch-id', '--verbatim'], {
      cwd: this.root,
      input: this.git(args),
      maxBuffer: BUFFER,
    });
    return out
      .toString()
      .split('\n')
      .map((line) => line.split(' '))
      .filter((parts): parts is [string, string] => !!parts[0] && !!parts[1]);
  }

  private patchId(diff: string): string | null {
    if (!diff.trim()) return null;
    const out = execFileSync('git', ['patch-id', '--verbatim'], { cwd: this.root, input: diff, maxBuffer: BUFFER });
    return out.toString().split(' ')[0]?.trim() || null;
  }

  private git(args: string[]): string {
    return execFileSync('git', args, {
      cwd: this.root,
      maxBuffer: BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).toString();
  }

  private ok(args: string[]): boolean {
    try {
      execFileSync('git', args, { cwd: this.root, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
}
