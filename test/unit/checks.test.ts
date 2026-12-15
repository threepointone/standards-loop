import { describe, expect, it } from "vitest";
import { checkA11y } from "../../src/checks/a11y";
import { aggregate, checkLatency } from "../../src/checks/latency";
import { pagesFromSitemap, resolveUrls, runCheck } from "../../src/checks/run";
import type { AxeViolation, Measurer, PageLoadSample } from "../../src/measure/types";
import { parseStandards } from "../../src/standards/parse";

const [latency, a11y] = parseStandards(`site: https://example.com
## Fast
Pages load in under 600 ms.
- pages: /, /slow
- measure: LCP, p75 of 5 runs
## Accessible
No serious or critical axe violations on any page.
- pages: sitemap
`).standards as [any, any];

function measurer(pages: Record<string, { lcp?: number[]; axe?: AxeViolation[]; fail?: string }>): Measurer & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async measurePage(url, options): Promise<PageLoadSample[]> {
      calls.push(`measure ${url} x${options.runs} ${options.profile}`);
      const page = pages[url];
      if (!page || page.fail) throw new Error(page?.fail ?? "net::ERR_CONNECTION_REFUSED");
      return page.lcp!.map((lcpMs) => ({ status: 200, ttfbMs: Math.round(lcpMs / 2), lcpMs }));
    },
    async runAxe(url) {
      calls.push(`axe ${url}`);
      const page = pages[url];
      if (!page || page.fail) throw new Error(page?.fail ?? "net::ERR_CONNECTION_REFUSED");
      return page.axe ?? [];
    },
  };
}

const violation = (id: string, impact: AxeViolation["impact"]): AxeViolation => ({ id, impact, help: `${id} help`, helpUrl: `https://axe.test/${id}`, nodes: 1, targets: ["img"] });

describe("aggregate", () => {
  it("computes median and nearest-rank p75", () => {
    expect(aggregate([5, 1, 3], "median")).toBe(3);
    expect(aggregate([4, 1, 3, 2], "median")).toBe(3);
    expect(aggregate([100, 200, 300, 400, 500], "p75")).toBe(400);
    expect(aggregate([100], "p75")).toBe(100);
  });
});

describe("checkLatency", () => {
  it("fails only the pages over budget and reports the worst", async () => {
    const m = measurer({
      "https://example.com/": { lcp: [120, 110, 130, 500, 125] },
      "https://example.com/slow": { lcp: [950, 990, 960, 1010, 940] },
    });
    const result = await checkLatency(latency, ["https://example.com/", "https://example.com/slow"], m);
    expect(m.calls).toEqual(["measure https://example.com/ x5 mobile", "measure https://example.com/slow x5 mobile"]);
    expect(result.ok).toBe(false);
    expect(result.summary).toBe("1 of 2 page(s) over 600 ms p75 LCP (worst: https://example.com/slow at 990 ms)");
    expect(result.evidence).toContain("| https://example.com/ | 130 ms | 600 ms |");
    expect(result.evidence).toContain("**fail**");
  });

  it("passes when every page is within budget", async () => {
    const m = measurer({ "https://example.com/": { lcp: [120, 110, 130, 140, 125] } });
    expect(await checkLatency(latency, ["https://example.com/"], m)).toMatchObject({ ok: true, summary: "1 page(s) within 600 ms p75 LCP" });
  });

  it("is inconclusive when nothing could be measured", async () => {
    const result = await checkLatency(latency, ["https://example.com/"], measurer({}));
    expect(result).toMatchObject({ ok: true, error: "net::ERR_CONNECTION_REFUSED" });
  });
});

describe("checkA11y", () => {
  it("counts only the impact levels the standard names", async () => {
    const m = measurer({
      "https://example.com/": { axe: [violation("region", "moderate")] },
      "https://example.com/bad": { axe: [violation("image-alt", "critical"), violation("color-contrast", "serious"), violation("region", "moderate")] },
    });
    const result = await checkA11y(a11y, ["https://example.com/", "https://example.com/bad"], m);
    expect(result.ok).toBe(false);
    expect(result.summary).toBe("2 axe violation(s) on 1 of 2 page(s)");
    expect(result.evidence).toContain("[image-alt](https://axe.test/image-alt)");
    expect(result.evidence).not.toContain("region");
  });

  it("passes a clean site", async () => {
    const m = measurer({ "https://example.com/": { axe: [] } });
    expect(await checkA11y(a11y, ["https://example.com/"], m)).toMatchObject({ ok: true });
  });
});

describe("urls", () => {
  const sitemap = `<?xml version="1.0"?><urlset><url><loc>https://prod.example/</loc></url><url><loc> https://prod.example/bad </loc></url><url><loc>https://prod.example/bad</loc></url></urlset>`;
  const fetcher = (async (input: RequestInfo | URL) => (String(input).endsWith("/sitemap.xml") ? new Response(sitemap) : new Response("", { status: 404 }))) as typeof fetch;

  it("re-roots sitemap entries on the base being checked", async () => {
    expect(await pagesFromSitemap("https://preview-123.example.dev", fetcher)).toEqual(["https://preview-123.example.dev/", "https://preview-123.example.dev/bad"]);
  });

  it("resolves listed pages and sitemap pages", async () => {
    expect(await resolveUrls(latency, { baseUrl: "https://example.com" })).toEqual(["https://example.com/", "https://example.com/slow"]);
    expect(await resolveUrls(a11y, { baseUrl: "https://example.com" }, fetcher)).toEqual(["https://example.com/", "https://example.com/bad"]);
  });

  it("runCheck never throws: a missing site is inconclusive", async () => {
    const result = await runCheck(latency, { baseUrl: null }, { measurer: () => measurer({}), readFile: async () => null });
    expect(result).toMatchObject({ ok: true, error: "relative pages need a top-level `site:` in STANDARDS.md" });
  });

  it("agent-judged standards are a clean stub in v0", async () => {
    const [agent] = parseStandards("## Friendly\nBe nice.\n- kind: agent\n").standards;
    const result = await runCheck(agent!, { baseUrl: null }, { measurer: () => measurer({}), readFile: async () => null });
    expect(result).toMatchObject({ ok: true, error: "agent-judged standards are not run in v0" });
  });
});
