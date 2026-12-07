import { expect, it, vi } from 'vitest';
import { exportProjection, parseArgs, type NmemCall } from './chronicle-nmem-export.js';

const projection = {
  memories: [{ id: 'chr-en-1', title: '我', content: '当前档案', layer: 'entities' as const }],
  links: [],
};
function fake() {
  let deleted = false;
  return vi.fn<NmemCall>(async (args) => {
    if (args[0] === 'spaces') return { spaces: [{ id: 'chronicle' }] };
    if (args[1] === 'delete') {
      if (args.includes('--dry-run')) return { would_delete: [{ id: 'chr-ev-1', exists: !deleted }] };
      deleted = true;
      return { ok: true };
    }
    if (args[1] === 'list')
      return { total: deleted ? 0 : 1, memories: deleted ? [] : [{ id: 'chr-ev-1', source: 'chronicle-export' }] };
    return { ok: true };
  });
}
it('writes the replacement before removing owned legacy memories', async () => {
  const call = fake();
  await exportProjection(projection, parseArgs([]), call);
  const commands = call.mock.calls.map(([a]) => a.slice(0, 2).join(' '));
  expect(commands.indexOf('m add')).toBeLessThan(commands.indexOf('m delete'));
  expect(call.mock.calls.find(([a]) => a[1] === 'delete')?.[0]).toEqual([
    'm',
    'delete',
    'chr-ev-1',
    '--space',
    'chronicle',
    '--force',
  ]);
});

it('includes archived owned records in cleanup while preserving manual records', async () => {
  let removed = false;
  const call = vi.fn<NmemCall>(async (args) => {
    if (args[0] === 'spaces') return { spaces: [{ id: 'chronicle' }] };
    if (args[1] === 'list') {
      expect(args).toContain('--state');
      expect(args).toContain('all');
      const memories = [
        ...(!removed ? [{ id: 'chr-ev-1', source: 'chronicle-export', state: 'archived' }] : []),
        { id: 'chr-ev-2', source: 'manual', state: 'archived' },
      ];
      return { total: memories.length, memories };
    }
    if (args[1] === 'delete' && args.includes('--dry-run'))
      return {
        would_delete: args
          .slice(2, args.indexOf('--space'))
          .map((id) => ({ id, exists: id === 'chr-ev-2' || !removed })),
      };
    if (args[1] === 'show')
      return { id: args[2], space_id: 'chronicle', source: args[2] === 'chr-ev-2' ? 'manual' : 'chronicle-export' };
    if (args[1] === 'delete') {
      removed = true;
      return { ok: true };
    }
    return { ok: true };
  });
  await exportProjection(projection, parseArgs([]), call);
  const deletes = call.mock.calls.filter(([a]) => a[1] === 'delete' && a.includes('--force'));
  expect(deletes).toHaveLength(1);
  expect(deletes[0][0]).toContain('chr-ev-1');
  expect(deletes[0][0]).not.toContain('chr-ev-2');
});
it.each([['--dry-run'], ['--limit', '1'], ['--layers', 'entities']])(
  'does not clean up partial/dry exports %j',
  async (...args) => {
    const call = fake();
    await exportProjection(projection, parseArgs(args), call);
    expect(call.mock.calls.some(([a]) => a.includes('delete'))).toBe(false);
  },
);
it('never cleans up after a replacement write fails', async () => {
  const fallback = fake();
  const call = vi.fn<NmemCall>(async (args) => {
    if (args[1] === 'add') throw new Error('offline');
    return fallback(args);
  });
  await expect(exportProjection(projection, parseArgs([]), call)).rejects.toThrow(/cleanup was not run/);
  expect(call.mock.calls.some(([a]) => a.includes('delete'))).toBe(false);
});
it('refuses cleanup when memory inventory is truncated', async () => {
  const fallback = fake();
  const call = vi.fn<NmemCall>(async (args) =>
    args[0] === 'm' && args[1] === 'list' ? { total: 2, memories: [{ id: 'chr-ev-1' }] } : fallback(args),
  );
  await expect(exportProjection(projection, parseArgs([]), call)).rejects.toThrow(/incomplete memory list/);
  expect(call.mock.calls.some(([a]) => a.includes('delete'))).toBe(false);
});
