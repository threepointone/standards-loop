// Local driver: Playwright + Chromium. Used by the integration tests and the
// `npm run check` CLI. Never imported by the Worker.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium, type Browser } from "playwright";
import { BrowserMeasurer, PROFILES, type BrowserDriver, type DriverPage, type DriverPageOptions } from "./core";
import type { Measurer } from "./types";

class PlaywrightDriver implements BrowserDriver {
  private browser: Promise<Browser> | null = null;

  constructor(private executablePath?: string) {}

  async newPage(options: DriverPageOptions): Promise<DriverPage> {
    this.browser ??= chromium.launch({
      executablePath: this.executablePath,
      // Chromium refuses to sandbox when run as root (CI containers).
      args: process.getuid?.() === 0 ? ["--no-sandbox"] : [],
    });
    const browser = await this.browser;
    const profile = PROFILES[options.profile];
    const context = await browser.newContext({
      viewport: profile.viewport,
      deviceScaleFactor: profile.deviceScaleFactor,
      userAgent: profile.userAgent,
      isMobile: options.profile === "mobile",
    });
    if (options.initScript) await context.addInitScript({ content: options.initScript });
    const page = await context.newPage();
    return {
      async goto(url) {
        const response = await page.goto(url, { waitUntil: "load", timeout: 45_000 });
        return response?.status() ?? 0;
      },
      evaluate: <T>(expression: string) => page.evaluate(expression) as Promise<T>,
      async addScript(source) {
        await page.addScriptTag({ content: source });
      },
      async close() {
        await context.close();
      },
    };
  }

  async close(): Promise<void> {
    if (!this.browser) return;
    const browser = await this.browser.catch(() => null);
    this.browser = null;
    await browser?.close();
  }
}

export function loadAxeSource(): string {
  const require = createRequire(import.meta.url);
  return readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
}

/**
 * Which browser to launch: an explicit path, then $CHROMIUM_PATH, then the
 * Chromium that `npx playwright install chromium` downloaded, then a system Chrome.
 */
export function findBrowser(explicit?: string): string | undefined {
  if (explicit) return explicit;
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  try {
    if (existsSync(chromium.executablePath())) return undefined; // Playwright's own
  } catch {
    // fall through to system browsers
  }
  return ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => existsSync(p));
}

export function createPlaywrightMeasurer(options: { executablePath?: string } = {}): Measurer {
  return new BrowserMeasurer(new PlaywrightDriver(findBrowser(options.executablePath)), loadAxeSource());
}
