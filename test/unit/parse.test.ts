import { describe, expect, it } from "vitest";
import { applyFill, compileStandards, type GapFiller } from "../../src/standards/compile";
import { parseDuration, parseRaw, parseSeverity, parseStandards, parseThresholdMs, resolvePageUrl, serializeCompiled, slugify, validateCompiled } from "../../src/standards/parse";

const EXAMPLE = `# Standards
site: https://example.com

## Pages load fast
Pages load in under 600 ms.
- pages: /, /pricing
- measure: LCP, p75 of 5 runs, mobile profile
- every: 6h
- on-fail: pr

## Dependencies stay patched
Watch OSV for advisories on our dependencies and ship patches as soon as they land.
- feed: osv
- severity: high and up
- on-fail: pr, auto-merge patch releases when CI is green

## Pages stay accessible
No serious or critical axe violations on any page.
- pages: sitemap
- also-on: every PR preview
- on-fail: pr
`;

describe("parseStandards", () => {
  it("compiles the example from the design without a model", () => {
    const compiled = parseStandards(EXAMPLE);
    expect(compiled.site).toBe("https://example.com");
    expect(compiled.standards.map((s) => [s.id, s.kind])).toEqual([
      ["pages-load-fast", "latency"],
      ["dependencies-stay-patched", "cve"],
      ["pages-stay-accessible", "a11y"],
    ]);
    const [latency, cve, a11y] = compiled.standards;

    expect(latency).toMatchObject({
      text: "Pages load in under 600 ms.",
      pages: ["/", "/pricing"],
      pagesFrom: "list",
      schedule: { everySeconds: 6 * 3600, onPullRequest: false },
      onFail: { action: "pr", autoMerge: "none" },
      latency: { metric: "lcp", thresholdMs: 600, runs: 5, aggregate: "p75", profile: "mobile" },
      unresolved: [],
    });
    expect(cve).toMatchObject({
      cve: { feed: "osv", minSeverity: "high" },
      onFail: { action: "pr", autoMerge: "patch" },
      pages: [],
      unresolved: [],
    });
    expect(a11y).toMatchObject({
      pagesFrom: "sitemap",
      pages: [],
      schedule: { everySeconds: 24 * 3600, onPullRequest: true },
      a11y: { impacts: ["serious", "critical"] },
      unresolved: [],
    });
    expect(compiled.standards.every((s) => s.latency === undefined || s.kind === "latency")).toBe(true);
  });

  it("round-trips through compiled.json", () => {
    const compiled = parseStandards(EXAMPLE);
    expect(validateCompiled(JSON.parse(serializeCompiled(compiled)))).toEqual(compiled);
    expect(serializeCompiled(compiled).endsWith("}\n")).toBe(true);
  });

  it("ignores code fences, sub-headings and other top-level sections", () => {
    const raw = parseRaw("# A\nsite: https://a.test/\n\n## One\nText here.\n```\n## Not a standard\n- every: 1h\n```\n### Notes\n- every: 2h\n\n# Appendix\n- every: 9h\n");
    expect(raw.site).toBe("https://a.test");
    expect(raw.standards).toHaveLength(1);
    expect(raw.standards[0]).toMatchObject({ title: "One", text: "Text here.", keys: { every: "2h" } });
  });

  it("gives duplicate headings distinct ids", () => {
    const compiled = parseStandards("## Fast\nUnder 1s.\n- kind: latency\n\n## Fast\nUnder 2s.\n- kind: latency\n");
    expect(compiled.standards.map((s) => s.id)).toEqual(["fast", "fast-2"]);
    expect(compiled.standards.map((s) => s.latency!.thresholdMs)).toEqual([1000, 2000]);
  });

  it("honours explicit keys over inference", () => {
    const [s] = parseStandards("## API is quick\nThe accessibility API answers quickly.\n- kind: latency\n- pages: /api/health\n- threshold: 250ms\n- measure: TTFB, median of 3 runs, desktop\n- every: never\n- on-fail: issue\n").standards;
    expect(s).toMatchObject({
      kind: "latency",
      latency: { metric: "ttfb", thresholdMs: 250, runs: 3, aggregate: "median", profile: "desktop" },
      schedule: { everySeconds: null },
      onFail: { action: "issue", autoMerge: "none" },
      source: "explicit",
    });
  });

  it("marks what it cannot resolve instead of guessing", () => {
    const { standards } = parseStandards("## Copy is friendly\nError messages are written in a warm, plain tone.\n\n## Home is snappy\nThe home page feels fast.\n- kind: latency\n");
    expect(standards[0]).toMatchObject({ kind: "agent", unresolved: ["kind"], agent: { rubric: "Error messages are written in a warm, plain tone." } });
    expect(standards[1]).toMatchObject({ kind: "latency", unresolved: ["latency.thresholdMs"] });
  });

  it("never auto-merges outside cve standards", () => {
    const [s] = parseStandards("## Fast\nUnder 1s.\n- kind: latency\n- on-fail: pr, auto-merge\n").standards;
    expect(s!.onFail).toEqual({ action: "pr", autoMerge: "none" });
  });
});

describe("helpers", () => {
  it("parses durations", () => {
    expect(parseDuration("6h")).toBe(21600);
    expect(parseDuration("30 min")).toBe(1800);
    expect(parseDuration("1d")).toBe(86400);
    expect(parseDuration("daily")).toBe(86400);
    expect(parseDuration("soon")).toBeNull();
  });
  it("parses thresholds", () => {
    expect(parseThresholdMs("Pages load in under 600 ms.")).toBe(600);
    expect(parseThresholdMs("LCP < 2.5s on mobile")).toBe(2500);
    expect(parseThresholdMs("within 1,5 seconds")).toBe(1500);
    expect(parseThresholdMs("pages are fast")).toBeNull();
  });
  it("parses severities", () => {
    expect(parseSeverity("high and up")).toBe("high");
    expect(parseSeverity("medium+")).toBe("moderate");
    expect(parseSeverity("critical only")).toBe("critical");
    expect(parseSeverity("")).toBeNull();
  });
  it("slugifies", () => {
    expect(slugify("Pages load fast!")).toBe("pages-load-fast");
    expect(slugify("  Ünïcode & symbols  ")).toBe("unicode-symbols");
    expect(slugify("???")).toBe("standard");
  });
  it("resolves pages against a base", () => {
    expect(resolvePageUrl("/pricing", "https://example.com")).toBe("https://example.com/pricing");
    expect(resolvePageUrl("pricing", "https://preview.example.dev/")).toBe("https://preview.example.dev/pricing");
    expect(resolvePageUrl("https://other.test/x", "https://example.com")).toBe("https://other.test/x");
    expect(resolvePageUrl("/x", null)).toBeNull();
  });
  it("rejects malformed compiled.json", () => {
    expect(() => validateCompiled({ version: 2, standards: [] })).toThrow();
    expect(() => validateCompiled({ version: 1, standards: [{ id: "Bad Id" }] })).toThrow(/bad id/);
  });
});

describe("compileStandards", () => {
  const GAPPY = "## Copy is friendly\nError messages are written in a warm, plain tone.\n\n## Home is snappy\nThe home page feels fast.\n- kind: latency\n";

  it("does not call the model when nothing is unresolved", async () => {
    let calls = 0;
    const filler: GapFiller = { fill: async () => (calls++, []) };
    const compiled = await compileStandards(EXAMPLE, filler);
    expect(calls).toBe(0);
    expect(compiled).toEqual(parseStandards(EXAMPLE));
  });

  it("asks the model only about gaps and merges its answers", async () => {
    const asked: string[] = [];
    const filler: GapFiller = {
      fill: async (_md, gaps) => {
        asked.push(...gaps.map((g) => g.id));
        return [
          { id: "copy-is-friendly", kind: "agent", threshold_ms: null, metric: null, impacts: null, min_severity: null, rubric: "- Every error message names what went wrong" },
          { id: "home-is-snappy", kind: "a11y", threshold_ms: 1800, metric: "lcp", impacts: null, min_severity: null, rubric: null },
        ];
      },
    };
    const compiled = await compileStandards(GAPPY, filler);
    expect(asked).toEqual(["copy-is-friendly", "home-is-snappy"]);
    expect(compiled.standards[0]).toMatchObject({ kind: "agent", agent: { rubric: "- Every error message names what went wrong" }, unresolved: [], source: "model" });
    // The author wrote `kind: latency`: the model may fill the threshold but not change the kind.
    expect(compiled.standards[1]).toMatchObject({ kind: "latency", latency: { thresholdMs: 1800 }, unresolved: [], source: "model" });
  });

  it("keeps the deterministic result when the model fails", async () => {
    const compiled = await compileStandards(GAPPY, { fill: async () => Promise.reject(new Error("boom")) });
    expect(compiled).toEqual(parseStandards(GAPPY));
  });

  it("turns a latency guess with no number into an agent rubric", () => {
    const [spec] = parseStandards("## Something vague\nThings are good.\n").standards;
    applyFill(spec!, { id: spec!.id, kind: "latency", threshold_ms: null, metric: null, impacts: null, min_severity: null, rubric: null }, {});
    expect(spec).toMatchObject({ kind: "agent", agent: { rubric: "Things are good." } });
    expect(spec!.latency).toBeUndefined();
  });
});
