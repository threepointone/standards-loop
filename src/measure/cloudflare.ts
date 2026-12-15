// Production driver: Cloudflare Browser Rendering via @cloudflare/puppeteer.

import puppeteer, { type Browser, type BrowserWorker } from "@cloudflare/puppeteer";
import { BrowserMeasurer, PROFILES, type BrowserDriver, type DriverPage, type DriverPageOptions } from "./core";
import type { Measurer } from "./types";

class PuppeteerDriver implements BrowserDriver {
  private browser: Promise<Browser> | null = null;

  constructor(private binding: BrowserWorker) {}

  private launch(): Promise<Browser> {
    this.browser ??= puppeteer.launch(this.binding);
    return this.browser;
  }

  async newPage(options: DriverPageOptions): Promise<DriverPage> {
    const browser = await this.launch();
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const profile = PROFILES[options.profile];
    await page.setViewport({ ...profile.viewport, deviceScaleFactor: profile.deviceScaleFactor, isMobile: options.profile === "mobile" });
    await page.setUserAgent(profile.userAgent);
    await page.setCacheEnabled(false);
    if (options.initScript) await page.evaluateOnNewDocument(options.initScript);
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

export function createCloudflareMeasurer(binding: BrowserWorker, axeSource: string): Measurer {
  return new BrowserMeasurer(new PuppeteerDriver(binding), axeSource);
}
