import fs from 'fs';
import path from 'path';

import { log } from '../../shared/log.js';
import { seededShuffle } from '../../shared/util/seeded-shuffle.js';
import type { EudicWord } from './types.js';
import { lookupHeadword } from './dict-index.js';
import { eudicHost } from './host-context.js';

const EUDIC_EXPORT_GLOB_PREFIX = '我的学习记录_';

export interface EudicCsvResult {
  available: boolean;
  source: string;
  total: number;
  words: EudicWord[];
  message?: string;
  mode: 'newest' | 'shuffle';
  batch?: { index: number; count: number };
}

export interface EudicCsvReadOpts {
  shuffle?: boolean;
  batch?: number;
  seed?: string;
  offset?: number;
}

function selectEudicWords(
  all: EudicWord[],
  limit: number,
  opts: EudicCsvReadOpts,
  seed: string,
): { words: EudicWord[]; mode: 'newest' | 'shuffle'; batch?: { index: number; count: number } } {
  if (!opts.shuffle || all.length === 0) {
    const offset = Math.max(0, opts.offset ?? 0);
    return { words: all.slice(offset, offset + limit), mode: 'newest' };
  }
  const shuffled = seededShuffle(all, opts.seed ?? seed);
  const count = Math.max(1, Math.ceil(all.length / limit));
  const index = (((opts.batch ?? 0) % count) + count) % count;
  const start = index * limit;
  return { words: shuffled.slice(start, start + limit), mode: 'shuffle', batch: { index, count } };
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else if (c === '\r') {
        field += '\n';
        if (s[i + 1] === '\n') i++;
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const CJK = /[\u3000-\u303F\u3400-\u9FFF\uFF00-\uFFEF\u3040-\u30FF]/;
const POS_WORDS = new Set([
  'noun',
  'verb',
  'adjective',
  'adverb',
  'pronoun',
  'preposition',
  'conjunction',
  'exclamation',
  'determiner',
  'number',
  'idioms',
  'phrasal verb',
  'modal verb',
  'auxiliary verb',
]);
const LABELS = new Set([
  'informal',
  'formal',
  'literary',
  'technical',
  'figurative',
  'old-fashioned',
  'disapproving',
  'approving',
  'humorous',
  'slang',
  'specialist',
  'saying',
  'abbreviation',
  'symbol',
  'enlarge image',
]);
const SKIP_SUBSTR = [
  'verb forms',
  'present simple',
  'past simple',
  'past participle',
  '-ing form',
  'he / she / it',
  '動詞形式',
  'topics',
  'extra examples',
  'word origin',
  'grammar point',
  'which word',
  'see also',
  'british english',
  'american english',
  'north american english',
];

export function extractEnglishGloss(_word: string, exp: string): string {
  const lines = exp
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  for (const l of lines) {
    const ll = l.toLowerCase();
    if (l.includes('\t')) continue;
    if (l.startsWith('/') || l.startsWith('(') || l.startsWith('[') || l.startsWith('-')) continue;
    if (l.includes('·')) continue;
    if (POS_WORDS.has(ll) || LABELS.has(ll)) continue;
    if (/\b(superlative|comparative)\b/.test(ll) && l.split(' ').length <= 3) continue;
    if (SKIP_SUBSTR.some((k) => ll.includes(k))) continue;
    if (/^[a-z/ ,'’-]+$/.test(ll) && /\b(somebody|something)\b/.test(ll) && l.split(' ').length <= 4) continue;
    if (!/[a-z]{3,}/.test(ll)) continue;

    const m = CJK.exec(l);
    const gloss = (m ? l.slice(0, m.index) : l).replace(/[\s;；,，.。·-]+$/u, '').trim();
    if (gloss.length >= 8 && gloss.includes(' ')) return gloss;
  }
  return '';
}

function extractPhon(phonCol: string, exp: string): string {
  const m = /\/[^/\n]{1,40}\//.exec(phonCol) || /\/[^/\n]{1,40}\//.exec(exp);
  return m ? m[0] : '';
}

export function parseEudicCsvWords(text: string): EudicWord[] {
  const rows = parseCsv(text);
  const header = rows[0]?.map((cell) => cell.trim()) ?? [];
  const column = (name: string, required = true): number => {
    const index = header.indexOf(name);
    if (required && index < 0) throw new Error(`invalid Eudic CSV header: missing ${name}`);
    return index;
  };
  const wordColumn = column('单词');
  const definitionColumn = column('解释');
  const phonColumn = column('音标', false);
  const noteColumn = column('笔记', false);
  return rows
    .slice(1)
    .filter((row) => (row[wordColumn] ?? '').trim())
    .map((row) => {
      const word = (row[wordColumn] ?? '').trim();
      const blob = row[definitionColumn] ?? '';
      const hit = lookupHeadword(word);
      return {
        word,
        phon: hit?.ipa || extractPhon(phonColumn >= 0 ? (row[phonColumn] ?? '') : '', blob),
        exp: hit?.def || extractEnglishGloss(word, blob),
        context: (noteColumn >= 0 ? (row[noteColumn] ?? '') : '').trim(),
        star: 0,
        addTime: '',
      };
    });
}

export function resolveExportFile(): string {
  const sources = eudicHost.get();
  if (sources.exportCsv) return sources.exportCsv;
  const dir = sources.exportDir();
  if (!dir) return '';
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return '';
  }
  const candidates = entries
    .filter((n) => n.startsWith(EUDIC_EXPORT_GLOB_PREFIX) && n.toLowerCase().endsWith('.csv'))
    .map((n) => path.join(dir, n));
  if (candidates.length === 0) return '';
  return candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

interface CacheEntry {
  file: string;
  mtimeMs: number;
  words: EudicWord[];
}
let cache: CacheEntry | null = null;

export function readEudicCsvExport(limit = 150, opts: EudicCsvReadOpts = {}): EudicCsvResult {
  const file = resolveExportFile();
  if (!file) {
    return { available: false, source: '', total: 0, words: [], message: '未找到欧路学习记录导出 CSV', mode: 'newest' };
  }

  try {
    const mtimeMs = fs.statSync(file).mtimeMs;
    let all: EudicWord[];
    if (cache && cache.file === file && cache.mtimeMs === mtimeMs) {
      all = cache.words;
    } else {
      all = parseEudicCsvWords(fs.readFileSync(file, 'utf8'));
      cache = { file, mtimeMs, words: all };
    }
    const sel = selectEudicWords(all, limit, opts, String(mtimeMs));
    return {
      available: true,
      source: path.basename(file),
      total: all.length,
      words: sel.words,
      mode: sel.mode,
      ...(sel.batch ? { batch: sel.batch } : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn('eudic csv export read failed', { file, message });
    return { available: false, source: path.basename(file), total: 0, words: [], message, mode: 'newest' };
  }
}

export function __resetCsvCacheForTest(): void {
  cache = null;
}
