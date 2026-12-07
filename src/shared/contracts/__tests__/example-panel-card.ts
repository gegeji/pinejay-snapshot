import { afterAll, beforeAll } from 'vitest';
import { PANEL_COMPONENT_KEYS, PANEL_COMPONENT_SLOTS, type PanelComponentKey } from '../shared/panel.js';

export const exampleCardKey = 'wiki.overview-card' as PanelComponentKey;

export function registerExampleCard() {
  beforeAll(() => {
    (PANEL_COMPONENT_KEYS as unknown as string[]).push(exampleCardKey);
    Object.assign(PANEL_COMPONENT_SLOTS, { [exampleCardKey]: 'overview.card' });
  });
  afterAll(() => {
    const keys = PANEL_COMPONENT_KEYS as unknown as string[];
    keys.splice(keys.indexOf(exampleCardKey), 1);
    Reflect.deleteProperty(PANEL_COMPONENT_SLOTS, exampleCardKey);
  });
}
