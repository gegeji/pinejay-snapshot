import {
  listSavedContinuations,
  rememberContinuationForResume,
  setContinuation,
  type SavedContinuation,
} from '../../core/db/session-state.js';

export interface ResumeContextResult {
  continuation: string | undefined;
  text: string;
}

type Resolution = { kind: 'found'; id: string } | { kind: 'current' } | { kind: 'missing' } | { kind: 'ambiguous' };

function shortId(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 12)}…`;
}

function inactiveContexts(saved: SavedContinuation[], current: string | undefined): SavedContinuation[] {
  return saved.filter((item) => item.id !== current);
}

function resolveSelector(selector: string, saved: SavedContinuation[], current: string | undefined): Resolution {
  if (current === selector) return { kind: 'current' };
  const exact = saved.find((item) => item.id === selector);
  if (exact) return { kind: 'found', id: exact.id };

  if (/^[1-9]\d*$/.test(selector)) {
    const selected = saved[Number(selector) - 1];
    return selected ? { kind: 'found', id: selected.id } : { kind: 'missing' };
  }

  const matches = [
    ...(current?.startsWith(selector) ? [current] : []),
    ...saved.filter((item) => item.id.startsWith(selector)).map((item) => item.id),
  ];
  const uniqueMatches = [...new Set(matches)];
  if (uniqueMatches.length === 0) return { kind: 'missing' };
  if (uniqueMatches.length > 1) return { kind: 'ambiguous' };
  return uniqueMatches[0] === current ? { kind: 'current' } : { kind: 'found', id: uniqueMatches[0] };
}

function formatContextList(providerName: string, current: string | undefined, saved: SavedContinuation[]): string {
  const lines = [`Saved contexts for ${providerName}:`, `Current: ${current ? shortId(current) : '(new context)'}`];
  if (saved.length === 0) {
    lines.push('No inactive contexts are available. Use /clear after a context exists to save its pointer here.');
    return lines.join('\n');
  }

  lines.push(
    ...saved.map((item, index) => `${index + 1}. ${shortId(item.id)} — left ${item.savedAt}`),
    'Use /resume <number-or-id> to reactivate one. History is not copied or removed.',
  );
  return lines.join('\n');
}

export function runResumeContextCommand(
  providerName: string,
  current: string | undefined,
  selector: string | null,
): ResumeContextResult {
  const saved = inactiveContexts(listSavedContinuations(providerName), current);
  if (selector === null) {
    return { continuation: current, text: formatContextList(providerName, current, saved) };
  }

  const resolution = resolveSelector(selector, saved, current);
  if (resolution.kind === 'current') {
    return { continuation: current, text: `Context ${shortId(current ?? selector)} is already active.` };
  }
  if (resolution.kind === 'ambiguous') {
    return {
      continuation: current,
      text: 'That context prefix is ambiguous. Run /resume and use its list number or a longer ID prefix.',
    };
  }
  if (resolution.kind === 'missing') {
    return {
      continuation: current,
      text: 'Context not found. Run /resume to list contexts saved for the current provider and session.',
    };
  }

  if (current && current !== resolution.id) rememberContinuationForResume(providerName, current);
  setContinuation(providerName, resolution.id);
  return {
    continuation: resolution.id,
    text: `Resumed context ${shortId(resolution.id)} for ${providerName}. Your next message will continue it.`,
  };
}
