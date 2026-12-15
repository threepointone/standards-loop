// End-to-end detection against the real demo site: `wrangler dev` serves
// standards-loop-demo locally, and the same check code the Worker runs is
// driven by real Chromium + axe-core through the Playwright measurer.
//
//   DEMO_DIR=../standards-loop-demo npm run test:integration

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkCve } from "../../src/checks/cve";
import { compareSemver } from "../../src/checks/osv";
import { runCheck, type CheckDeps } from "../../src/checks/run";
import { createPlaywrightMeasurer } from "../../src/measure/playwright";
import type { Measurer } from "../../src/measure/types";
import { parseStandards } from "../../src/standards/parse";
import { fakeOsv, LODASH_VULNS } from "../fixtures/osv";

const DEMO_DIR = resolve(process.env.DEMO_DIR ?? "../standards-loop-demo");
const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const available = existsSync(resolve(DEMO_DIR, "STANDARDS.md")) && existsSync(resolve(DEMO_DIR, "node_modules"));

describe.skipIf(!available)("the demo site's planted problems", () => {
  let server: ChildProcess;
  let measurer: Measurer;
  let deps: CheckDeps;
  const standards = available ? parseStandards(readFileSync(resolve(DEMO_DIR, "STANDARDS.md"), "utf8")) : null;
  const standard = (id: string) => standards!.standards.find((s) => s.id === id)!;

  beforeAll(async () => {
    server = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1"], { cwd: DEMO_DIR, stdio: "ignore", detached: true });
    for (let i = 0; ; i++) {
      try {
        if ((await fetch(`${BASE}/`)).ok) break;
      } catch {
        // not up yet
      }
      if (i > 150) throw new Error("demo site did not start");
      await new Promise((r) => setTimeout(r, 200));
    }
    measurer = createPlaywrightMeasurer();
    deps = {
      measurer: () => measurer,
      readFile: async (path) => (existsSync(resolve(DEMO_DIR, path)) ? readFileSync(resolve(DEMO_DIR, path), "utf8") : null),
    };
  });

  afterAll(async () => {
    await measurer?.close?.();
    if (server?.pid) {
      try {
        process.kill(-server.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
  });

  it("STANDARDS.md compiles deterministically", () => {
    expect(standards!.standards.map((s) => [s.id, s.kind, s.unresolved])).toEqual([
      ["pages-load-fast", "latency", []],
      ["dependencies-stay-patched", "cve", []],
      ["pages-stay-accessible", "a11y", []],
    ]);
  });

  it("latency: /slow breaks the 600 ms LCP budget, / and /pricing do not", async () => {
    const result = await runCheck(standard("pages-load-fast"), { baseUrl: BASE }, deps);
    console.log(`\n[latency] ${result.summary}\n${result.evidence}\n`);
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(false);
    const pages = (result.data as { pages: Array<{ url: string; ok: boolean; valueMs: number; medianTtfbMs: number }> }).pages;
    expect(pages.map((p) => [new URL(p.url).pathname, p.ok])).toEqual([["/", true], ["/pricing", true], ["/slow", false]]);
    const slow = pages[2]!;
    expect(slow.valueMs).toBeGreaterThan(900);
    expect(slow.medianTtfbMs).toBeGreaterThan(850);
    expect(pages[0]!.valueMs).toBeLessThan(600);
  });

  it("a11y: axe finds the three planted violations on /bad and none elsewhere", async () => {
    const result = await runCheck(standard("pages-stay-accessible"), { baseUrl: BASE }, deps);
    console.log(`\n[a11y] ${result.summary}\n${result.evidence}\n`);
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(false);
    const pages = (result.data as { pages: Array<{ url: string; violations: Array<{ id: string; impact: string }> }> }).pages;
    // The sitemap's placeholder host was re-rooted onto the local server.
    expect(pages.map((p) => new URL(p.url).pathname)).toEqual(["/", "/pricing", "/bad", "/slow"]);
    const byPath = Object.fromEntries(pages.map((p) => [new URL(p.url).pathname, p.violations.map((v) => v.id).sort()]));
    expect(byPath["/bad"]).toEqual(["color-contrast", "image-alt", "label"]);
    expect(byPath["/"]).toEqual([]);
    expect(byPath["/pricing"]).toEqual([]);
    expect(byPath["/slow"]).toEqual([]);
  });

  it("cve: the pinned lodash is flagged from the demo lockfile", async () => {
    // Try the real OSV API first; fall back to the recorded fixture when the host is not reachable.
    let result = await checkCve(standard("dependencies-stay-patched"), deps);
    let source = "api.osv.dev";
    if (result.error) {
      source = `fixture (OSV unreachable: ${result.error})`;
      result = await checkCve(standard("dependencies-stay-patched"), { ...deps, fetch: fakeOsv(LODASH_VULNS, compareSemver).fetch });
    }
    console.log(`\n[cve] via ${source}: ${result.summary}\n${result.evidence}\n`);
    expect(result.ok).toBe(false);
    const data = result.data as { lockfile: string; advisories: Array<{ package: string; version: string; id: string; severity: string }> };
    expect(data.lockfile).toBe("package-lock.json");
    expect(data.advisories.length).toBeGreaterThanOrEqual(2);
    expect(data.advisories.every((a) => a.package === "lodash" && a.version === "4.17.15")).toBe(true);
    expect(data.advisories.map((a) => a.id)).toContain("GHSA-35jh-r3h4-6jhm");
  });
});
