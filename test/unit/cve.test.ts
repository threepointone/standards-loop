import { describe, expect, it } from "vitest";
import { checkCve } from "../../src/checks/cve";
import { parsePackageLock, parsePnpmLock, parseYarnLock } from "../../src/checks/lockfile";
import { compareSemver, cvss3BaseScore, queryOsv, severityOf, toAdvisory } from "../../src/checks/osv";
import { parseStandards } from "../../src/standards/parse";
import { fakeOsv, LODASH_VULNS } from "../fixtures/osv";

const LOCK_V3 = JSON.stringify({
  name: "app",
  lockfileVersion: 3,
  packages: {
    "": { name: "app", dependencies: { lodash: "4.17.15" } },
    "node_modules/lodash": { version: "4.17.15" },
    "node_modules/@scope/pkg": { version: "1.2.3" },
    "node_modules/a/node_modules/lodash": { version: "4.17.21" },
    "node_modules/linked": { link: true, resolved: "packages/linked" },
    "packages/linked": { version: "0.0.0" },
  },
});

describe("lockfiles", () => {
  it("reads package-lock v2/v3, including nested and scoped packages", () => {
    expect(parsePackageLock(LOCK_V3)).toEqual([
      { name: "lodash", version: "4.17.15" },
      { name: "@scope/pkg", version: "1.2.3" },
      { name: "lodash", version: "4.17.21" },
    ]);
  });

  it("reads package-lock v1", () => {
    const v1 = JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: "1.0.0", dependencies: { b: { version: "2.0.0" } } }, git: { version: "github:x/y#abc" } } });
    expect(parsePackageLock(v1)).toEqual([
      { name: "a", version: "1.0.0" },
      { name: "b", version: "2.0.0" },
    ]);
  });

  it("reads pnpm-lock.yaml (v9 and v6 key styles)", () => {
    const v9 = "lockfileVersion: '9.0'\n\nimporters:\n  .:\n    dependencies:\n      lodash:\n        specifier: 4.17.15\n        version: 4.17.15\n\npackages:\n\n  lodash@4.17.15:\n    resolution: {integrity: sha512-x}\n\n  '@scope/pkg@1.2.3(react@19.0.0)':\n    resolution: {integrity: sha512-y}\n";
    expect(parsePnpmLock(v9)).toEqual([
      { name: "lodash", version: "4.17.15" },
      { name: "@scope/pkg", version: "1.2.3" },
    ]);
    const v6 = "lockfileVersion: '6.0'\n\npackages:\n\n  /lodash@4.17.15:\n    resolution: {integrity: sha512-x}\n\n  /@scope/pkg@1.2.3:\n    dev: false\n";
    expect(parsePnpmLock(v6)).toEqual([
      { name: "lodash", version: "4.17.15" },
      { name: "@scope/pkg", version: "1.2.3" },
    ]);
  });

  it("reads yarn.lock (classic and berry)", () => {
    const classic = '# yarn lockfile v1\n\n"@scope/pkg@^1.0.0":\n  version "1.2.3"\n  resolved "https://x"\n\nlodash@4.17.15, lodash@^4.17.0:\n  version "4.17.15"\n';
    expect(parseYarnLock(classic)).toEqual([
      { name: "@scope/pkg", version: "1.2.3" },
      { name: "lodash", version: "4.17.15" },
    ]);
    const berry = '__metadata:\n  version: 8\n\n"lodash@npm:4.17.15":\n  version: 4.17.15\n  resolution: "lodash@npm:4.17.15"\n';
    expect(parseYarnLock(berry)).toEqual([{ name: "lodash", version: "4.17.15" }]);
  });
});

describe("OSV", () => {
  it("computes CVSS v3 base scores", () => {
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H")).toBe(9.8);
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H")).toBe(7.2);
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:H/A:H")).toBe(7.4);
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L")).toBe(5.3);
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N")).toBe(6.1);
    expect(cvss3BaseScore("nonsense")).toBeNull();
  });

  it("derives severity from the label, else from CVSS", () => {
    expect(severityOf({ id: "x", database_specific: { severity: "HIGH" } })).toBe("high");
    expect(severityOf({ id: "x", severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" }] })).toBe("critical");
    expect(severityOf({ id: "x" })).toBe("unknown");
  });

  it("compares semver", () => {
    expect(compareSemver("4.17.15", "4.17.21")).toBeLessThan(0);
    expect(compareSemver("4.17.21", "4.17.21")).toBe(0);
    expect(compareSemver("10.0.0", "9.9.9")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
  });

  it("picks the lowest fix above the installed version and flags patch bumps", () => {
    const a = toAdvisory({ name: "lodash", version: "4.17.15" }, LODASH_VULNS[1]!);
    expect(a).toMatchObject({ fixedIn: "4.17.19", patchBump: true, severity: "high" });
    const major = toAdvisory({ name: "x", version: "1.4.0" }, { id: "GHSA-x", affected: [{ package: { name: "x" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "2.0.0" }] }] }] });
    expect(major).toMatchObject({ fixedIn: "2.0.0", patchBump: false });
  });

  it("sends exact versions to querybatch and hydrates each advisory once", async () => {
    const osv = fakeOsv(LODASH_VULNS, compareSemver);
    const advisories = await queryOsv([{ name: "lodash", version: "4.17.15" }, { name: "lodash", version: "4.17.21" }, { name: "left-pad", version: "1.3.0" }], osv.fetch);
    expect(osv.requests[0]).toEqual({
      url: "https://api.osv.dev/v1/querybatch",
      body: {
        queries: [
          { package: { name: "lodash", ecosystem: "npm" }, version: "4.17.15" },
          { package: { name: "lodash", ecosystem: "npm" }, version: "4.17.21" },
          { package: { name: "left-pad", ecosystem: "npm" }, version: "1.3.0" },
        ],
      },
    });
    expect(osv.requests.filter((r) => r.url.includes("/v1/vulns/"))).toHaveLength(3);
    expect(advisories.map((a) => [a.package, a.version, a.id, a.severity])).toEqual([
      ["lodash", "4.17.15", "GHSA-35jh-r3h4-6jhm", "high"],
      ["lodash", "4.17.15", "GHSA-p6mc-m468-83gw", "high"],
      ["lodash", "4.17.15", "GHSA-29mw-wpgm-hmr9", "moderate"],
    ]);
  });

  it("follows per-query pagination", async () => {
    let call = 0;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/querybatch")) {
        const body = JSON.parse(String(init!.body));
        call++;
        if (call === 1) return Response.json({ results: [{ vulns: [{ id: "A" }], next_page_token: "t1" }, {}] });
        expect(body.queries).toEqual([{ package: { name: "p", ecosystem: "npm" }, version: "1.0.0", page_token: "t1" }]);
        return Response.json({ results: [{ vulns: [{ id: "B" }] }] });
      }
      return Response.json({ id: url.split("/").pop() });
    }) as typeof fetch;
    const advisories = await queryOsv([{ name: "p", version: "1.0.0" }, { name: "q", version: "1.0.0" }], fetcher);
    expect(advisories.map((a) => a.id)).toEqual(["A", "B"]);
  });
});

describe("checkCve", () => {
  const standard = parseStandards("## Dependencies stay patched\nWatch OSV.\n- feed: osv\n- severity: high and up\n").standards[0]!;
  const files = (lock: string | null): ((path: string) => Promise<string | null>) => async (path) =>
    path === "package-lock.json" ? lock : path === "package.json" ? JSON.stringify({ dependencies: { lodash: "4.17.15" } }) : null;

  it("fails on high advisories and ignores those below the bar", async () => {
    const result = await checkCve(standard, { readFile: files(LOCK_V3), fetch: fakeOsv(LODASH_VULNS, compareSemver).fetch });
    expect(result.ok).toBe(false);
    expect(result.summary).toBe("2 advisory(ies) at high+ affecting lodash@4.17.15");
    expect(result.evidence).toContain("GHSA-35jh-r3h4-6jhm");
    expect(result.evidence).not.toContain("GHSA-29mw-wpgm-hmr9");
    expect(result.evidence).toContain("| yes |");
    expect((result.data as { patchOnly: boolean }).patchOnly).toBe(true);
  });

  it("passes once the lockfile is patched", async () => {
    const patched = LOCK_V3.replaceAll("4.17.15", "4.17.21");
    const result = await checkCve(standard, { readFile: files(patched), fetch: fakeOsv(LODASH_VULNS, compareSemver).fetch });
    expect(result).toMatchObject({ ok: true, summary: "no high+ advisories across 2 package(s)" });
  });

  it("is inconclusive, not failing, without a lockfile or when OSV is down", async () => {
    expect(await checkCve(standard, { readFile: files(null) })).toMatchObject({ ok: true, error: "no lockfile" });
    const down = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
    expect(await checkCve(standard, { readFile: files(LOCK_V3), fetch: down })).toMatchObject({ ok: true, error: "OSV querybatch failed: 503" });
  });
});
