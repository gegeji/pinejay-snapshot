import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  evaluatePanelContract,
  PANEL_CONTRACT_FILE,
  PANEL_CORE_ROUTES_FILE,
  PANEL_REGISTRY_FILE,
} from './panel-contract-check.js';

const contract = `
export const PANEL_SLOTS = ['overview.card', 'page', 'nav.entry'] as const;
export const PANEL_SLOT_SPECS = {
  'overview.card': { sizes: ['s3', 'm6', 'l12'], route: 'none' },
  page: { sizes: [], route: 'page' },
  'nav.entry': { sizes: [], route: 'link' },
} as const satisfies Readonly<Record<PanelSlot, SlotSpec>>;
export const CORE_RAIL_SLOT_IDS = ['overview', 'sessions', 'other'] as const;
export const PANEL_COMPONENT_KEYS = ['demo.card', 'demo.page', 'demo.nav'] as const;
export const PANEL_COMPONENT_SLOTS = {
  'demo.card': 'overview.card',
  'demo.page': 'page',
  'demo.nav': 'nav.entry',
} as const satisfies Readonly<Record<PanelComponentKey, PanelSlot>>;
`;
const registry = `
export const PANEL_COMPONENT_REGISTRY: PanelComponentRegistry = {
  'demo.card': lazy(() => import('../components/DemoCard')),
  'demo.page': lazy(() => import('../pages/DemoPage')),
  'demo.nav': lazy(() => import('../components/DemoNav')),
};
`;
const host = `
api.contributePanel({ id: 'demo.card', slot: 'overview.card', component: 'demo.card', titleKey: 't', order: 1, size: 'l12' });
api.contributePanel({ id: 'demo.page', slot: 'page', component: 'demo.page', titleKey: 't', order: 1, route: { path: '/demo', boardRoute: 'demo', subtree: true } });
api.contributePanel({ id: 'demo.nav', slot: 'nav.entry', component: 'demo.nav', titleKey: 't', order: 1, route: { path: '/demo/list' }, placement: { after: 'sessions' }, links: [{ path: '/demo/list', titleKey: 'a' }, { path: '/demo', titleKey: 'b' }] });
`;
const HOST_FILE = 'src/modules/demo/extension.ts';

function run(files: Record<string, string>): { code: string; message: string }[] {
  const all: Record<string, string> = {
    [PANEL_CONTRACT_FILE]: contract,
    [PANEL_REGISTRY_FILE]: registry,
    [HOST_FILE]: host,
    ...files,
  };
  return evaluatePanelContract(Object.keys(all), (file) => all[file] ?? null);
}

const codes = (issues: { code: string }[]) => issues.map((issue) => issue.code);

describe('panel contract architecture rule', () => {
  it('passes when the keys, the registry and the declarations agree', () => {
    expect(run({})).toEqual([]);
  });

  it('does nothing in a tree without the panel contract', () => {
    expect(evaluatePanelContract([HOST_FILE], (file) => (file === HOST_FILE ? host : null))).toEqual([]);
  });

  it('reports a key without a registry entry and a registry entry without a key', () => {
    const issues = run({
      [PANEL_REGISTRY_FILE]: `export const PANEL_COMPONENT_REGISTRY = { 'demo.card': x, 'demo.extra': y };`,
    });
    expect(issues).toEqual([
      { code: 'panel-registry-missing-key', message: 'component key demo.page has no Web registry entry' },
      { code: 'panel-registry-missing-key', message: 'component key demo.nav has no Web registry entry' },
      { code: 'panel-registry-unknown-key', message: 'Web registry entry demo.extra is not a component key' },
    ]);
  });

  it('reports a registry that is not an object literal, and a contract that is not literal', () => {
    expect(codes(run({ [PANEL_REGISTRY_FILE]: 'export const PANEL_COMPONENT_REGISTRY = build();' }))).toContain(
      'panel-registry-unreadable',
    );
    expect(codes(run({ [PANEL_CONTRACT_FILE]: 'export const PANEL_SLOTS = makeSlots();' }))).toEqual([
      'panel-contract-unreadable',
    ]);
  });

  it('reports an unknown or unused component key', () => {
    const issues = run({
      [HOST_FILE]: `api.contributePanel({ id: 'a', slot: 'overview.card', component: 'demo.chart', titleKey: 't', order: 1, size: 's3' });`,
    });
    expect(codes(issues).sort()).toEqual([
      'panel-unknown-component',
      'panel-unused-component',
      'panel-unused-component',
      'panel-unused-component',
    ]);
  });

  it('holds each declaration to its slot, size and route', () => {
    const issues = run({
      [HOST_FILE]: `${host}
api.contributePanel({ id: 'b', slot: 'sidebar', component: 'demo.card', titleKey: 't', order: 1 });
api.contributePanel({ id: 'c', slot: 'page', component: 'demo.card', titleKey: 't', order: 1, route: { path: '/c', boardRoute: 'demo' } });
api.contributePanel({ id: 'd', slot: 'overview.card', component: 'demo.card', titleKey: 't', order: 1, size: 'xl' });
api.contributePanel({ id: 'e', slot: 'overview.card', component: 'demo.card', titleKey: 't', order: 1 });
api.contributePanel({ id: 'f', slot: 'overview.card', component: 'demo.card', titleKey: 't', order: 1, size: 's3', route: { path: '/f' } });
api.contributePanel({ id: 'g', slot: 'page', component: 'demo.page', titleKey: 't', order: 1, size: 'l12' });
`,
    });
    expect(issues.map((issue) => `${issue.code} ${issue.message}`)).toEqual([
      `panel-unknown-slot ${HOST_FILE}:6: unknown slot sidebar`,
      `panel-slot-mismatch ${HOST_FILE}:7: component demo.card renders in overview.card, not page`,
      `panel-size-violation ${HOST_FILE}:8: slot overview.card needs a size of s3, m6, l12`,
      `panel-size-violation ${HOST_FILE}:9: slot overview.card needs a size of s3, m6, l12`,
      `panel-route-violation ${HOST_FILE}:10: slot overview.card takes no route`,
      `panel-size-violation ${HOST_FILE}:11: slot page takes no size`,
      `panel-route-violation ${HOST_FILE}:11: slot page needs a route`,
    ]);
  });

  it('holds placement, links and subtree to the entry and page that take them', () => {
    const nav = (extra: string) =>
      `api.contributePanel({ id: 'n', slot: 'nav.entry', component: 'demo.nav', titleKey: 't', order: 1, route: { path: '/demo' }, ${extra} });`;
    const page = `api.contributePanel({ id: 'demo.page', slot: 'page', component: 'demo.page', titleKey: 't', order: 1, route: { path: '/demo', boardRoute: 'demo', subtree: true } });`;
    const messages = (declarations: string) =>
      run({
        [HOST_FILE]: `${page}\n${declarations}\napi.contributePanel({ id: 'c', slot: 'overview.card', component: 'demo.card', titleKey: 't', order: 1, size: 's3' });\n${nav('')}`,
      }).map((issue) => `${issue.code} ${issue.message.replace(`${HOST_FILE}:`, '')}`);
    expect(messages(nav(`placement: { after: 'other' }, links: [{ path: '/demo/x/y', titleKey: 'a' }]`))).toEqual([]);
    expect(messages(nav(`placement: { after: 'chronicle' }`))).toEqual([
      'panel-unknown-core-slot 2: placement.after chronicle is not a core slot',
    ]);
    expect(messages(nav(`links: [{ path: '/other', titleKey: 'a' }]`))).toEqual([
      'panel-link-out-of-pages 2: link /other is neither a page this file contributes nor below its subtree page',
    ]);
    expect(messages(nav(`links: [{ path: '/demoish', titleKey: 'a' }]`))).toEqual([
      'panel-link-out-of-pages 2: link /demoish is neither a page this file contributes nor below its subtree page',
    ]);
    expect(
      messages(
        `api.contributePanel({ id: 'd', slot: 'overview.card', component: 'demo.card', titleKey: 't', order: 1, size: 's3', placement: { after: 'other' }, links: [] });`,
      ),
    ).toEqual([
      'panel-extras-violation 2: slot overview.card takes no placement',
      'panel-extras-violation 2: slot overview.card takes no links',
    ]);
    expect(
      messages(
        `api.contributePanel({ id: 'e', slot: 'nav.entry', component: 'demo.nav', titleKey: 't', order: 1, route: { path: '/demo', subtree: true } });`,
      ),
    ).toEqual(['panel-extras-violation 2: slot nav.entry takes no subtree route']);
    expect(messages(nav(`links: build()`))).toEqual([
      'panel-contribution-not-literal 2: links need an array literal of objects with literal path and titleKey',
    ]);
  });

  it('keeps core routes out of the module page prefix', () => {
    const app = `
      <Route path="/memory" element={<A />} />
      <Route path="/m/wiki" element={<B />} />
      <Route path="m" element={<C />} />
      <Route path="/modules" element={<D />} />`;
    expect(run({ [PANEL_CORE_ROUTES_FILE]: app }).map((issue) => issue.message)).toEqual([
      `${PANEL_CORE_ROUTES_FILE}: core route path="/m/wiki" is under the module page prefix /m/`,
      `${PANEL_CORE_ROUTES_FILE}: core route path="m" is under the module page prefix /m/`,
    ]);
  });

  it('requires literal declarations', () => {
    expect(codes(run({ [HOST_FILE]: `${host}\napi.contributePanel(cardFor('demo'));` }))).toEqual([
      'panel-contribution-not-literal',
    ]);
    expect(
      codes(
        run({
          [HOST_FILE]: `${host}\napi.contributePanel({ id: 'x', slot, component: 'demo.card', titleKey: 't', order: 1, size: 's3' });`,
        }),
      ),
    ).toEqual(['panel-contribution-not-literal']);
  });

  it('passes on the repository as it is', () => {
    const root = path.resolve(import.meta.dirname, '../../..');
    const read = (file: string) =>
      fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file), 'utf8') : null;
    const hostFiles = fs
      .readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .map((file) => `src/${file.split(path.sep).join('/')}`);
    expect(read(PANEL_CORE_ROUTES_FILE)).not.toBeNull();
    expect(evaluatePanelContract([...hostFiles, PANEL_REGISTRY_FILE], read)).toEqual([]);
  });
});
