import type { Page } from '@playwright/test';

const CHRONICLE_MODULES = {
  contractVersion: null,
  modules: [
    {
      id: 'chronicle',
      contributions: [
        {
          id: 'chronicle.page',
          slot: 'page',
          component: 'chronicle.page',
          titleKey: 'shell.nav.chronicle',
          order: 40,
          route: { path: '/m/chronicle', boardRoute: 'chronicle reads', subtree: true },
        },
      ],
    },
  ],
};

export async function enableChronicleModule(page: Page): Promise<void> {
  await page.route('**/api/runtime-board/modules', (route) => route.fulfill({ json: CHRONICLE_MODULES }));
}
