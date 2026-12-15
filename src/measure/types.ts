import type { AxeImpact } from "../standards/types";

export interface PageLoadSample {
  /** HTTP status of the main document. */
  status: number;
  /** Time to first byte of the main document, ms. */
  ttfbMs: number;
  /** Largest Contentful Paint, ms; null if the browser reported none. */
  lcpMs: number | null;
}

export interface AxeViolation {
  id: string;
  impact: AxeImpact | null;
  help: string;
  helpUrl: string;
  /** Number of offending nodes. */
  nodes: number;
  /** CSS selectors of the first few offending nodes. */
  targets: string[];
}

export interface MeasureOptions {
  runs: number;
  profile: "mobile" | "desktop";
}

/**
 * Everything that needs a real browser sits behind this interface.
 * Production: Cloudflare Browser Rendering. Tests and the local CLI: Playwright.
 */
export interface Measurer {
  measurePage(url: string, options: MeasureOptions): Promise<PageLoadSample[]>;
  runAxe(url: string): Promise<AxeViolation[]>;
  close?(): Promise<void>;
}
