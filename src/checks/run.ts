import type { Measurer } from "../measure/types";
import { resolvePageUrl } from "../standards/parse";
import type { CompiledStandard } from "../standards/types";
import { checkA11y } from "./a11y";
import { checkCve, type CveDeps } from "./cve";
import { checkLatency, errorMessage } from "./latency";
import type { CheckResult } from "./types";

export interface CheckDeps extends CveDeps {
  /** Lazily created so a CVE-only run never opens a browser. */
  measurer(): Measurer;
  fetch?: typeof fetch;
}

export interface CheckTarget {
  /** Origin to check: the standard's `site`, or a PR preview URL. */
  baseUrl: string | null;
}

const MAX_SITEMAP_PAGES = 25;

/** Read `<loc>` entries from /sitemap.xml and re-root them on `baseUrl` (so previews work). */
export async function pagesFromSitemap(baseUrl: string, fetcher: typeof fetch = fetch): Promise<string[]> {
  const response = await fetcher(new URL("/sitemap.xml", baseUrl).toString());
  if (!response.ok) throw new Error(`sitemap.xml responded ${response.status}`);
  const xml = await response.text();
  const urls: string[] = [];
  for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
    try {
      const loc = new URL(m[1]!.replace(/&amp;/g, "&"));
      urls.push(new URL(loc.pathname + loc.search, baseUrl).toString());
    } catch {
      // skip malformed entries
    }
  }
  return [...new Set(urls)].slice(0, MAX_SITEMAP_PAGES);
}

export async function resolveUrls(standard: CompiledStandard, target: CheckTarget, fetcher?: typeof fetch): Promise<string[]> {
  if (standard.pagesFrom === "sitemap") {
    if (!target.baseUrl) throw new Error("`pages: sitemap` needs a top-level `site:` in STANDARDS.md");
    return pagesFromSitemap(target.baseUrl, fetcher);
  }
  const urls = standard.pages.map((p) => resolvePageUrl(p, target.baseUrl));
  if (urls.some((u) => u === null)) throw new Error("relative pages need a top-level `site:` in STANDARDS.md");
  return urls as string[];
}

/** Run one standard's check. Never throws: failures to run come back as `error`. */
export async function runCheck(standard: CompiledStandard, target: CheckTarget, deps: CheckDeps): Promise<CheckResult> {
  const inconclusive = (message: string): CheckResult => ({
    standardId: standard.id,
    kind: standard.kind,
    ok: true,
    summary: `check did not run: ${message}`,
    evidence: message,
    data: {},
    error: message,
  });
  try {
    switch (standard.kind) {
      case "cve":
        return await checkCve(standard, deps);
      case "latency": {
        const urls = await resolveUrls(standard, target, deps.fetch);
        if (urls.length === 0) return inconclusive("no pages to check");
        return await checkLatency(standard, urls, deps.measurer());
      }
      case "a11y": {
        const urls = await resolveUrls(standard, target, deps.fetch);
        if (urls.length === 0) return inconclusive("no pages to check");
        return await checkA11y(standard, urls, deps.measurer());
      }
      case "agent":
        // v0: custom agent-judged standards are compiled and stored but not run.
        return inconclusive("agent-judged standards are not run in v0");
    }
  } catch (error) {
    return inconclusive(errorMessage(error));
  }
}
