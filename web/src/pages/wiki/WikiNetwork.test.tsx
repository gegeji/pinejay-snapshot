import { afterEach, describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { WikiNetwork, NETWORK_DRAWN } from './WikiNetwork';
import { __clearLayoutCacheForTest, layoutNetwork, type LayoutNode } from './wikiLayout';

afterEach(() => __clearLayoutCacheForTest());

const node = (id: string, width = 90, height = 30): LayoutNode => ({ id, width, height });

describe('layoutNetwork', () => {
  const nodes = ['a', 'b', 'c', 'd', 'e', 'f', 'lonely'].map((id) => node(id));
  const edges = [
    { a: 'a', b: 'b' },
    { a: 'b', b: 'c' },
    { a: 'c', b: 'a' },
    { a: 'd', b: 'e' },
    { a: 'e', b: 'f' },
  ];

  it('puts the same pages in the same place every time', () => {
    const first = layoutNetwork(nodes, edges);
    __clearLayoutCacheForTest();
    const again = layoutNetwork([...nodes].reverse(), [...edges].reverse());
    expect([...again.positions.entries()].sort()).toEqual([...first.positions.entries()].sort());
  });

  it('keeps labels apart and pages without lines outside the graph', () => {
    const layout = layoutNetwork(nodes, edges);
    const placed = nodes.map((n) => ({ ...n, ...layout.positions.get(n.id)! }));
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) {
        const a = placed[i]!;
        const b = placed[j]!;
        const apart =
          Math.abs(a.x - b.x) >= (a.width + b.width) / 2 || Math.abs(a.y - b.y) >= (a.height + b.height) / 2;
        expect(apart).toBe(true);
      }
    }
    const lonely = layout.positions.get('lonely')!;
    const linked = placed.filter((n) => n.id !== 'lonely');
    const below = lonely.y > Math.max(...linked.map((n) => n.y + n.height / 2));
    const beside = lonely.x > Math.max(...linked.map((n) => n.x + n.width / 2));
    expect(below || beside).toBe(true);
  });

  it('puts pages without lines beside a tall graph and under a wide one', () => {
    const chain = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'].map((id) => node(id));
    const links = chain.slice(1).map((n, index) => ({ a: chain[index]!.id, b: n.id }));
    const layout = layoutNetwork([...chain, node('alone')], links);
    const placed = chain.map((n) => layout.positions.get(n.id)!);
    const width = Math.max(...placed.map((p) => p.x)) - Math.min(...placed.map((p) => p.x));
    const height = Math.max(...placed.map((p) => p.y)) - Math.min(...placed.map((p) => p.y));
    const alone = layout.positions.get('alone')!;
    if (width / height < 1.3) expect(alone.x).toBeGreaterThan(Math.max(...placed.map((p) => p.x)));
    else expect(alone.y).toBeGreaterThan(Math.max(...placed.map((p) => p.y)));
  });

  it('lays out pages that have no lines at all in rows', () => {
    const layout = layoutNetwork([node('x'), node('y')], []);
    expect(layout.positions.get('x')!.y).toBe(layout.positions.get('y')!.y);
  });
});

describe('WikiNetwork', () => {
  it('draws only the most talked-about pages plus the active one', () => {
    const pages = Array.from({ length: 60 }, (_, index) => ({
      id: `pg_${index}`,
      title: `主题 ${index}`,
      updatedAt: '2026-11-14T08:00:00.000Z',
      talked: 60 - index,
    }));
    const links = pages.slice(1).map((page, index) => ({ a: pages[index]!.id, b: page.id, reason: 'invented' }));
    render(
      <MemoryRouter>
        <WikiNetwork
          network={{ pages, links }}
          active="pg_59"
          onActive={() => undefined}
          centred={null}
          narrow={false}
        />
      </MemoryRouter>,
    );
    const drawn = document.querySelectorAll('[data-network-point]');
    expect(drawn).toHaveLength(NETWORK_DRAWN.wide + 1);
    expect(document.querySelector('[data-network-point="pg_59"]')).not.toBeNull();
    expect(document.querySelector('[data-network-point="pg_50"]')).toBeNull();
  });
});
