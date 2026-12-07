import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SHOTS = process.env.OFFICE_SHOTS_DIR;
const NOON = new Date('2026-11-28T12:00:00');
const NIGHT = new Date('2026-11-28T23:30:00');

type Stage = 'triage' | 'deferred' | 'todo' | 'review' | 'mergeable' | 'follow-up' | 'done';
const STATUS: Record<Stage, string> = {
  triage: 'proposed',
  deferred: 'deferred',
  todo: 'ready',
  review: 'awaiting-verification',
  mergeable: 'awaiting-integration',
  'follow-up': 'follow-up',
  done: 'done',
};

function entries(at: Date) {
  const out: Array<Record<string, unknown>> = [];
  const add = (stage: Stage, count: number, extra: (index: number) => Record<string, unknown> = () => ({})) => {
    for (let index = 0; index < count; index += 1)
      out.push({
        id: `DEV-${stage}-${index}`,
        title: `示例事项 ${stage} ${index}`,
        kind: 'feature',
        status: STATUS[stage],
        module: '示例模块',
        impact: '示例影响',
        priority: 0,
        createdAt: new Date(at.getTime() - 86_400_000 * 3).toISOString(),
        updatedAt: new Date(at.getTime() - 3_600_000).toISOString(),
        stage,
        ...extra(index),
      });
  };
  add('triage', 21);
  add('todo', 13);
  add('review', 4);
  add('mergeable', 3);
  add('follow-up', 7, (index) => (index < 2 ? { flags: ['merged-unverified'] } : {}));
  add('done', 3);
  return out;
}

function office(at: Date, extra = 0) {
  const seen = (minutes: number) => new Date(at.getTime() - minutes * 60_000).toISOString();
  return {
    desks: [
      {
        id: 'desk-0a0a0a0a',
        name: 'Host A',
        machine: 'host-a',
        agent: 'codex',
        order: 1,
        lastSeenAt: seen(1),
        createdAt: seen(9000),
        state: 'working',
        members: [{ id: 'desk-0a0a0a0a', machine: 'host-a', agent: 'codex' }],
        work: [{ itemId: 'DEV-todo-1', title: '修史群消息投递失败后重试', agent: 'Codex', startedAt: seen(12) }],
      },
      {
        id: 'desk-0b0b0b0b',
        name: 'example-host-7f3a-longname',
        machine: 'example-host-7f3a-longname',
        agent: 'codex',
        order: 2,
        lastSeenAt: seen(3),
        createdAt: seen(9000),
        state: 'present',
        members: [{ id: 'desk-0b0b0b0b', machine: 'mac', agent: 'codex' }],
        work: [],
      },
      {
        id: 'desk-0c0c0c0c',
        name: 'Public',
        machine: 'public',
        agent: null,
        order: 3,
        lastSeenAt: seen(90),
        createdAt: seen(9000),
        state: 'away',
        members: [{ id: 'desk-0c0c0c0c', machine: 'public', agent: null }],
        work: [],
      },
      ...Array.from({ length: extra }, (_, index) => ({
        id: `desk-extra-${index}`,
        name: `Extra ${index + 1}`,
        machine: `extra-${index}`,
        agent: 'codex',
        order: 4 + index,
        lastSeenAt: seen(2),
        createdAt: seen(9000),
        state: index % 2 ? 'present' : 'working',
        members: [{ id: `desk-extra-${index}`, machine: `extra-${index}`, agent: 'codex' }],
        work:
          index % 2
            ? []
            : Array.from({ length: index === 0 ? 5 : 1 }, (_, job) => ({
                itemId: `DEV-todo-${index + 4 + job * 10}`,
                title: `示例事项 ${job + 1}`,
                agent: 'Codex',
                role: index === 0 && job === 0 ? 'verification' : 'implementation',
                startedAt: seen(30 - job),
              })),
      })),
    ],
    review: [{ itemId: 'DEV-review-0', title: '示例验收', agent: 'verifier', startedAt: seen(4) }],
    lastEvent: 40,
  };
}

const EVENTS: Array<Record<string, unknown>> = [
  {
    seq: 41,
    at: NOON.toISOString(),
    kind: 'status',
    itemId: 'DEV-triage-0',
    title: '新登记',
    from: null,
    to: 'proposed',
  },
  {
    seq: 42,
    at: NOON.toISOString(),
    kind: 'sent-back',
    itemId: 'DEV-review-1',
    role: 'verification',
    agent: 'verifier',
  },
];

const MORE_EVENTS: Array<Record<string, unknown>> = [
  {
    seq: 43,
    at: NOON.toISOString(),
    kind: 'started',
    itemId: 'DEV-todo-2',
    role: 'implementation',
    desk: 'desk-0b0b0b0b',
  },
  { seq: 44, at: NOON.toISOString(), kind: 'integrated', itemId: 'DEV-mergeable-0' },
];

function withReturn<T extends { desks: Array<Record<string, unknown>> }>(data: T, back: boolean): T {
  if (!back) return data;
  return {
    ...data,
    desks: data.desks.map((desk) => (desk.id === 'desk-0c0c0c0c' ? { ...desk, state: 'present' } : desk)),
  };
}

async function serve(
  page: Page,
  at: Date,
  events: false | Array<Record<string, unknown>> | true = false,
  extra = 0,
  returning = false,
) {
  const played = events === true ? EVENTS : events || [];
  const reads: string[] = [];
  await page.route('**/api/auth/session', (route) =>
    route.fulfill({ json: { configured: true, authenticated: true, provider: 'passkey', username: 'Owner' } }),
  );
  await page.route('**/api/runtime-board/development**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/runtime-board/development') {
      reads.push('list');
      return route.fulfill({ json: entries(at) });
    }
    if (url.pathname === '/api/runtime-board/development/office') {
      reads.push(url.search);
      const after = url.searchParams.get('after');
      return route.fulfill({
        json: {
          ...withReturn(office(at, extra), returning && after !== null),
          events: after === '40' ? played : [],
          lastEvent: after !== null && played.length ? Number(played.at(-1)?.seq) : 40,
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: 'development_item_not_found' } });
  });
  return reads;
}

async function shoot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: resolve(SHOTS, `office-${name}.png`), fullPage: true });
}

const VIEWS = [
  { name: 'light', width: 1440, colorScheme: 'light' as const },
  { name: 'dark', width: 1440, colorScheme: 'dark' as const },
  { name: 'narrow', width: 390, colorScheme: 'light' as const },
];

test.describe('development office', () => {
  for (const view of VIEWS) {
    test(`draws each desk in its state over the stage counts (${view.name})`, async ({ page }) => {
      await page.clock.install({ time: NOON });
      await page.setViewportSize({ width: view.width, height: 900 });
      await page.emulateMedia({ colorScheme: view.colorScheme });
      await serve(page, NOON);
      await page.goto('/runtime/development?view=office');
      const scene = page.locator('[data-office-scene]').first();
      await expect(scene).toBeVisible();
      await expect(page.locator('[data-office-desk="desk-0a0a0a0a"]').first()).toHaveAttribute(
        'data-office-state',
        'working',
      );
      await expect(page.locator('[data-office-desk="desk-0b0b0b0b"]').first()).toHaveAttribute(
        'data-office-state',
        'present',
      );
      await expect(page.locator('[data-office-desk="desk-0c0c0c0c"]').first()).toHaveAttribute(
        'data-office-state',
        'away',
      );
      await expect(page.locator('[data-office-bubble]').first()).toContainText('12');
      const longTag = page.locator('[data-office-desk="desk-0b0b0b0b"] [data-office-tag]').first();
      await expect(longTag.locator('title')).toHaveText('example-host-7f3a-longname');
      await expect(longTag).toContainText('…');
      const counts = page.locator('[data-office-counts]');
      await expect(counts).toContainText('21');
      await expect(counts).toContainText('13');
      await expect(page.locator('[data-office-pin="red"]').first()).toBeVisible();
      await shoot(page, view.name);
    });
  }

  test('dims the office and shows the moon in quiet hours', async ({ page }) => {
    await page.clock.install({ time: NIGHT });
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page, NIGHT);
    await page.goto('/runtime/development?view=office');
    await expect(page.locator('[data-office-moon]')).toBeVisible();
    await shoot(page, 'quiet');
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(page.locator('[data-office-moon]').first()).toBeVisible();
    await shoot(page, 'quiet-narrow');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await shoot(page, 'quiet-dark');
  });

  test('plays new events after the first read and never replays history', async ({ page }) => {
    await page.clock.install({ time: NOON });
    await page.setViewportSize({ width: 1440, height: 900 });
    const reads = await serve(page, NOON, true);
    await page.goto('/runtime/development?view=office');
    await expect(page.locator('[data-office-scene]').first()).toBeVisible();
    expect(reads.filter((read) => read !== 'list')[0]).toBe('');
    const listReads = reads.filter((read) => read === 'list').length;
    await page.clock.fastForward(10_500);
    await expect.poll(() => reads.some((search) => search === '?after=40')).toBe(true);
    await expect(page.locator('.office-postman-in')).toHaveCount(1);
    await expect(page.locator('[data-office-block="door"] .office-door-let-in')).toHaveCount(1);
    const door = page.locator('[data-office-block="door"]').first();
    const postmanAt = (time: number) =>
      door.evaluate((root, at) => {
        for (const animation of root.getAnimations({ subtree: true })) {
          animation.pause();
          animation.currentTime = at;
        }
        const box = (root.querySelector('[data-office-postman]') as SVGGraphicsElement).getBoundingClientRect();
        return { x: box.x, bottom: box.y + box.height };
      }, time);
    const entering = await postmanAt(200);
    const hopping = await postmanAt(800);
    const arrived = await postmanAt(2_000);
    expect(arrived.x - entering.x).toBeGreaterThan(30);
    expect(Math.abs(hopping.bottom - arrived.bottom)).toBeGreaterThan(1);
    await door.evaluate((root) => {
      for (const animation of root.getAnimations({ subtree: true })) animation.play();
    });
    await shoot(page, 'arrive');
    await expect.poll(() => reads.filter((read) => read === 'list').length).toBeGreaterThan(listReads);
    await page.clock.fastForward(3_000);
    await expect(page.locator('[data-office-alert]')).toBeVisible();
    await shoot(page, 'sent-back');
    await page.clock.fastForward(3_000);
    await expect(page.locator('[data-office-postman]')).toHaveCount(1);
  });

  test('keeps the still picture under reduced motion', async ({ page }) => {
    await page.clock.install({ time: NOON });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page, NOON, true);
    await page.goto('/runtime/development?view=office');
    await expect(page.locator('[data-office-frame]')).toHaveAttribute('data-office-reduced', 'true');
    await page.clock.fastForward(10_500);
    await page.clock.fastForward(3_000);
    await expect(page.locator('[data-office-alert]')).toHaveCount(0);
    await expect(page.locator('.office-postman-in')).toHaveCount(0);
    expect(errors.filter((text) => text.includes('Maximum update depth'))).toEqual([]);
  });

  for (const width of [1920, 1440, 900, 390, 360, 320]) {
    test(`keeps eight desks at reading size and wraps them into rows (${width})`, async ({ page }) => {
      await page.clock.install({ time: NOON });
      await page.setViewportSize({ width, height: 900 });
      await serve(page, NOON, false, 5);
      await page.goto('/runtime/development?view=office');
      await expect(page.locator('[data-office-desk]')).toHaveCount(8);
      const scales = await page
        .locator('[data-office-scene]')
        .evaluateAll((rows) =>
          rows.map(
            (row) =>
              (row as SVGSVGElement).getBoundingClientRect().width / (row as SVGSVGElement).viewBox.baseVal.width,
          ),
        );
      expect(scales.length).toBeGreaterThan(1);
      for (const scale of scales) expect(12 * scale).toBeGreaterThanOrEqual(11);
      const smallest = await page
        .locator('[data-office-scene] text')
        .evaluateAll((texts) =>
          Math.min(
            ...texts.map(
              (text) =>
                Number(getComputedStyle(text).fontSize.replace('px', '')) *
                ((text.closest('svg') as SVGSVGElement).getBoundingClientRect().width /
                  (text.closest('svg') as SVGSVGElement).viewBox.baseVal.width),
            ),
          ),
        );
      expect(smallest).toBeGreaterThanOrEqual(11);
      await expect(page.locator('[data-office-pose="review"]')).toHaveCount(1);
      await expect(page.locator('[data-office-bubble] text').filter({ hasText: /2/ }).first()).toBeVisible();
      const frame = await page.locator('[data-office-frame]').boundingBox();
      for (const tag of await page.locator('[data-office-tag]').all()) {
        const box = await tag.boundingBox();
        expect(box && frame && box.x >= frame.x - 1 && box.x + box.width <= frame.x + frame.width + 1).toBe(true);
      }
      await shoot(page, `rows-${width}`);
    });
  }

  test('keeps the jays moving between events', async ({ page }) => {
    await page.clock.install({ time: NOON });
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page, NOON, false, 1);
    await page.goto('/runtime/development?view=office');
    await expect(page.locator('[data-office-scene]').first()).toBeVisible();
    for (const selector of [
      '.office-typing .office-body',
      '.office-napping .office-body',
      '.office-z',
      '.office-lens',
      '.office-cloud',
    ]) {
      const loop = await page
        .locator(selector)
        .first()
        .evaluate((node) => getComputedStyle(node).animationIterationCount);
      expect(loop, selector).toBe('infinite');
    }
  });

  test('plays a start and a merge at the Host A desk as whole actions', async ({ page }) => {
    await page.clock.install({ time: NOON });
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page, NOON, MORE_EVENTS);
    await page.goto('/runtime/development?view=office');
    await expect(page.locator('[data-office-scene]').first()).toBeVisible();
    await page.clock.fastForward(10_500);
    await expect(page.locator('[data-office-desk="desk-0b0b0b0b"] .office-walk')).toHaveCount(1);
    await expect(page.locator('[data-office-block="shelf"] .office-lift')).toHaveCount(1);
    await shoot(page, 'start');
    await page.clock.fastForward(2_700);
    await expect(page.locator('[data-office-merge] .office-stamper')).toHaveCount(1);
    await expect(page.locator('[data-office-merge] .office-stamper-cheer .office-nut')).toHaveCount(1);
    await expect(page.locator('[data-office-note-in]')).toHaveCount(1);
    await shoot(page, 'merge');
    const started = Date.now();
    const review = page.locator('[data-office-host]').first();
    const at = (time: number) =>
      review.evaluate((root, moment) => {
        for (const animation of root.getAnimations({ subtree: true })) {
          animation.pause();
          animation.currentTime = moment;
        }
        const look = (selector: string) => {
          const node = root.querySelector(selector) as SVGGraphicsElement;
          const box = node.getBoundingClientRect();
          return { x: box.x + box.width / 2, y: box.y + box.height / 2, shown: Number(getComputedStyle(node).opacity) };
        };
        return {
          walkIn: look('.office-stamper-in'),
          stand: look('.office-stamper-stand'),
          cheer: look('.office-stamper-cheer'),
          walkOut: look('.office-stamper-out'),
          plane: look('[data-office-flight] > g:last-child'),
          machine: Number(getComputedStyle(root.querySelector('[data-office-machine]') as Element).opacity),
        };
      }, time);
    const steps = { in: await at(300), stand: await at(1_800), cheer: await at(2_900), out: await at(4_300) };
    for (const step of Object.values(steps)) expect(step.machine).toBe(1);
    expect(steps.in.walkIn.shown).toBe(1);
    expect(steps.stand.stand.shown).toBe(1);
    expect(steps.cheer.cheer.shown).toBe(1);
    expect(steps.out.walkOut.shown).toBe(1);
    expect(steps.stand.stand.x - steps.in.walkIn.x).toBeGreaterThan(20);
    expect(steps.stand.stand.x - steps.out.walkOut.x).toBeGreaterThan(20);
    const flight = [await at(2_700), await at(3_100), await at(3_500)].map((step) => step.plane);
    for (const point of flight) expect(point.shown).toBeGreaterThan(0.5);
    const [first, middle, last] = flight;
    const chord = Math.hypot(last.x - first.x, last.y - first.y);
    const bend =
      Math.abs((last.x - first.x) * (first.y - middle.y) - (first.x - middle.x) * (last.y - first.y)) / chord;
    expect(chord).toBeGreaterThan(30);
    expect(bend).toBeGreaterThan(4);
    await shoot(page, 'merge-flight');
    await review.evaluate((root) => {
      for (const animation of root.getAnimations({ subtree: true })) {
        if (animation.effect?.getComputedTiming().endTime === Infinity) animation.play();
        else animation.finish();
      }
    });
  });

  test('opens the door and walks back to the seat when a desk comes back online', async ({ page }) => {
    await page.clock.install({ time: NOON });
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page, NOON, false, 0, true);
    await page.goto('/runtime/development?view=office');
    await expect(page.locator('[data-office-desk="desk-0c0c0c0c"]').first()).toHaveAttribute(
      'data-office-state',
      'away',
    );
    await page.clock.fastForward(10_500);
    await expect(page.locator('[data-office-desk="desk-0c0c0c0c"]').first()).toHaveAttribute(
      'data-office-state',
      'present',
    );
    await expect(page.locator('[data-office-block="door"] .office-door-open')).toHaveCount(1);
    await expect(page.locator('[data-office-block="door"] .office-walk-out')).toHaveCount(1);
    await expect(page.locator('[data-office-desk="desk-0c0c0c0c"] .office-walk')).toHaveCount(1);
    await shoot(page, 'return');
  });

  test('keeps the English working label and the typing dots inside the bubble', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('nanoclaw-locale', 'en'));
    await page.clock.install({ time: NOON });
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page, NOON, false, 5);
    await page.goto('/runtime/development?view=office');
    const bubbles = page.locator('[data-office-bubble]');
    await expect(bubbles.first()).toBeVisible();
    expect(await bubbles.count()).toBeGreaterThan(1);
    const boxes = await bubbles.evaluateAll((nodes) =>
      nodes.map((node) => {
        const frame = (node.querySelector('path') as SVGGraphicsElement).getBBox();
        const parts = [...node.querySelectorAll('text, circle')].map((part) => (part as SVGGraphicsElement).getBBox());
        const cut = [...node.querySelectorAll('text')].some((text) => text.textContent?.includes('…'));
        return {
          inside: parts.every((part) => part.x >= frame.x - 0.5 && part.x + part.width <= frame.x + frame.width + 0.5),
          cut,
          full: node.querySelector('title')?.textContent ?? '',
          label: node.querySelector('text')?.textContent ?? '',
          text: node.textContent ?? '',
        };
      }),
    );
    for (const box of boxes) {
      expect(box.inside, box.label).toBe(true);
      if (box.cut) expect(box.full.length).toBeGreaterThan(0);
    }
    expect(boxes.some((box) => /min/i.test(box.text))).toBe(true);
    const frame = await page.locator('[data-office-frame]').boundingBox();
    for (const tag of await page.locator('[data-office-tag]').all()) {
      const box = await tag.boundingBox();
      expect(box && frame && box.x >= frame.x - 1 && box.x + box.width <= frame.x + frame.width + 1).toBe(true);
    }
    await shoot(page, 'bubble-en');
  });
});
