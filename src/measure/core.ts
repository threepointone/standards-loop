// Browser-agnostic measurement logic. Puppeteer (Cloudflare Browser Rendering)
// and Playwright (local) differ only in how a page is opened, so each provides
// a tiny `BrowserDriver`; everything measured in the page is shared here.

import type { AxeImpact } from "../standards/types";
import type { AxeViolation, MeasureOptions, Measurer, PageLoadSample } from "./types";

export interface DriverPage {
  /** Navigate and wait for the load event. Returns the main document's HTTP status. */
  goto(url: string): Promise<number>;
  /** Evaluate a JavaScript expression (source text) in the page and return its JSON value. */
  evaluate<T>(expression: string): Promise<T>;
  /** Inject a script (source text) into the loaded page. */
  addScript(source: string): Promise<void>;
  close(): Promise<void>;
}

export interface DriverPageOptions {
  profile: "mobile" | "desktop";
  /** Script (source text) to run before any page script, on every navigation. */
  initScript?: string;
}

export interface BrowserDriver {
  /** Open a page in a fresh, cache-less browser context. */
  newPage(options: DriverPageOptions): Promise<DriverPage>;
  close(): Promise<void>;
}

export const PROFILES = {
  mobile: {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    userAgent:
      "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 StandardsLoop/0",
  },
  desktop: {
    viewport: { width: 1350, height: 940 },
    deviceScaleFactor: 1,
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 StandardsLoop/0",
  },
} as const;

// Records LCP candidates as the browser reports them.
export const LCP_INIT_SCRIPT = `(() => {
  window.__standardsLcp = null;
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__standardsLcp = entry.startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
  } catch (e) {}
})();`;

// Waits for LCP to settle: resolves once no new candidate has arrived for 400 ms (max 4 s).
const READ_TIMINGS = `new Promise((resolve) => {
  const nav = performance.getEntriesByType("navigation")[0];
  const started = Date.now();
  let last = window.__standardsLcp;
  let stableSince = Date.now();
  const tick = () => {
    const now = window.__standardsLcp;
    if (now !== last) { last = now; stableSince = Date.now(); }
    const waited = Date.now() - started;
    if ((last !== null && Date.now() - stableSince >= 400) || waited >= 4000) {
      resolve({ ttfbMs: nav ? nav.responseStart : 0, lcpMs: last });
    } else setTimeout(tick, 50);
  };
  tick();
})`;

const RUN_AXE = `axe.run(document, { resultTypes: ["violations"] }).then((r) => r.violations.map((v) => ({
  id: v.id,
  impact: v.impact || null,
  help: v.help,
  helpUrl: v.helpUrl,
  nodes: v.nodes.length,
  targets: v.nodes.slice(0, 5).map((n) => n.target.join(" ")),
})))`;

export class BrowserMeasurer implements Measurer {
  constructor(
    private driver: BrowserDriver,
    /** Source text of axe-core (axe.min.js). */
    private axeSource: string,
  ) {}

  async measurePage(url: string, options: MeasureOptions): Promise<PageLoadSample[]> {
    const samples: PageLoadSample[] = [];
    for (let i = 0; i < options.runs; i++) {
      const page = await this.driver.newPage({ profile: options.profile, initScript: LCP_INIT_SCRIPT });
      try {
        const status = await page.goto(url);
        const t = await page.evaluate<{ ttfbMs: number; lcpMs: number | null }>(READ_TIMINGS);
        samples.push({ status, ttfbMs: Math.round(t.ttfbMs), lcpMs: t.lcpMs === null ? null : Math.round(t.lcpMs) });
      } finally {
        await page.close();
      }
    }
    return samples;
  }

  async runAxe(url: string): Promise<AxeViolation[]> {
    const page = await this.driver.newPage({ profile: "desktop" });
    try {
      const status = await page.goto(url);
      if (status >= 400) throw new Error(`${url} responded ${status}`);
      await page.addScript(this.axeSource);
      const violations = await page.evaluate<Array<Omit<AxeViolation, "impact"> & { impact: string | null }>>(RUN_AXE);
      return violations.map((v) => ({ ...v, impact: v.impact as AxeImpact | null }));
    } finally {
      await page.close();
    }
  }

  async close(): Promise<void> {
    await this.driver.close();
  }
}
