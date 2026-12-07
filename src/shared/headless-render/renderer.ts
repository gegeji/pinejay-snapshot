import type { Browser, PuppeteerNode } from 'puppeteer-core';
import { log } from '../log.js';

export const DEFAULT_RENDER_VIEWPORT_WIDTH = 900;
export const DEFAULT_RENDER_MAX_WIDTH = 2000;

export type RenderTarget = string | { readonly url: string } | { readonly html: string };

export interface RenderOptions {
  readonly viewportWidth?: number;
  readonly maxWidth?: number;
  readonly renderReadyTimeoutMs?: number;
  readonly navigationTimeoutMs?: number;
}

export interface HeadlessRendererOptions {
  idleMs?: number;
  launcher?: Pick<PuppeteerNode, 'launch'>;
  chromiumPath?: string;
  scale?: number;
  renderReadyTimeoutMs?: number;
  navigationTimeoutMs?: number;
  viewportWidth?: number;
  maxWidth?: number;
}

export interface RendererSiteCookie {
  readonly name: string;
  readonly value: string;
  readonly url: string;
}

let siteCookie: RendererSiteCookie | undefined;

export function setRendererSiteCookie(cookie: RendererSiteCookie | undefined): void {
  siteCookie = cookie;
}

export function clearRendererSiteCookie(cookie: RendererSiteCookie): void {
  if (siteCookie === cookie) siteCookie = undefined;
}

function targetUrl(target: RenderTarget): string {
  if (typeof target === 'string') return target;
  if ('url' in target) return target.url;
  return `data:text/html;charset=utf-8,${encodeURIComponent(target.html)}`;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export class HeadlessRenderer {
  private browser: Browser | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private idleMs: number;
  private launcher: Pick<PuppeteerNode, 'launch'> | undefined;
  private launcherFactory: (() => Promise<Pick<PuppeteerNode, 'launch'>>) | undefined;
  private chromiumPath: string | undefined;
  private scale: number;
  private renderReadyTimeoutMs: number;
  private navigationTimeoutMs: number;
  private viewportWidth: number;
  private maxWidth: number;

  constructor(opts: HeadlessRendererOptions = {}) {
    this.idleMs = opts.idleMs ?? 60_000;
    const rawScale = opts.scale ?? (Number(process.env.NANOCLAW_WIDGET_SCALE) || 2);
    this.scale = Math.min(4, Math.max(1, rawScale));
    this.renderReadyTimeoutMs = opts.renderReadyTimeoutMs ?? 30_000;
    this.navigationTimeoutMs = opts.navigationTimeoutMs ?? 10_000;
    this.viewportWidth = opts.viewportWidth ?? DEFAULT_RENDER_VIEWPORT_WIDTH;
    this.maxWidth = opts.maxWidth ?? DEFAULT_RENDER_MAX_WIDTH;
    if (opts.launcher) {
      this.launcher = opts.launcher;
    } else {
      this.launcherFactory = async () => {
        const mod = await import('puppeteer-core');
        return mod.default as Pick<PuppeteerNode, 'launch'>;
      };
    }
    this.chromiumPath = opts.chromiumPath ?? process.env.NANOCLAW_CHROMIUM_PATH;
  }

  async rasterize(target: RenderTarget, options: RenderOptions = {}): Promise<Buffer> {
    const url = targetUrl(target);
    const viewportWidth = options.viewportWidth ?? this.viewportWidth;
    const maxWidth = options.maxWidth ?? this.maxWidth;
    const renderReadyTimeoutMs = options.renderReadyTimeoutMs ?? this.renderReadyTimeoutMs;
    const navigationTimeoutMs = options.navigationTimeoutMs ?? this.navigationTimeoutMs;
    if (!this.launcher && this.launcherFactory) {
      this.launcher = await this.launcherFactory();
      this.launcherFactory = undefined;
    }
    if (!this.launcher) throw new Error('headless renderer launcher not initialized');
    if (!this.browser) {
      this.browser = await this.launcher.launch({
        headless: true,
        executablePath: this.chromiumPath,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      });
    }
    this.resetIdle();

    const page = await this.browser.newPage();
    try {
      await page.setViewport({ width: viewportWidth, height: 600, deviceScaleFactor: this.scale });
      const cookie = siteCookie;
      if (cookie && sameOrigin(url, cookie.url)) {
        await page.setCookie({
          name: cookie.name,
          value: cookie.value,
          url: cookie.url,
          httpOnly: true,
          sameSite: 'Strict',
        });
      }
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: navigationTimeoutMs });
      await page.waitForFunction(
        "document.documentElement.dataset.widgetReady === 'true' || !!document.documentElement.dataset.widgetRenderError",
        { timeout: renderReadyTimeoutMs },
      );
      const renderError = (await page.evaluate("document.documentElement.dataset.widgetRenderError || ''")) as string;
      if (renderError) throw new Error(`widget render failed: ${renderError}`);

      // 300ms settle for widget-resize stabilization after explicit readiness.
      // NOTE: page.waitForTimeout was removed in puppeteer v22+; use raw
      // Promise/setTimeout instead to avoid runtime TypeError.
      await new Promise<void>((r) => setTimeout(r, 300));

      const contentWidth = (await page.evaluate(
        'Math.ceil(Math.max(document.documentElement.scrollWidth, document.body.scrollWidth))',
      )) as number;
      if (contentWidth > viewportWidth) {
        const width = Math.min(contentWidth, maxWidth);
        await page.setViewport({ width, height: 600, deviceScaleFactor: this.scale });
        await new Promise<void>((r) => setTimeout(r, 200));
      }

      const shot = await page.screenshot({
        type: 'png',
        fullPage: true,
        captureBeyondViewport: true,
      });
      return Buffer.isBuffer(shot) ? shot : Buffer.from(shot as Uint8Array);
    } finally {
      await page.close();
    }
  }

  private resetIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.shutdown().catch((err) =>
        log.warn('headless renderer idle shutdown failed', { err: (err as Error).message }),
      );
    }, this.idleMs);
  }

  async shutdown(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.browser) {
      const b = this.browser;
      this.browser = undefined;
      await b.close();
    }
  }

  isActive(): boolean {
    return this.browser !== undefined;
  }
}
