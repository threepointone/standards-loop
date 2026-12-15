// A fake OSV.dev, for tests. api.osv.dev is not reachable from the sandbox the
// tests were written in, so these advisory records were written by hand to
// match the shape of the real API (ids, severities and fixed versions are the
// published ones for lodash 4.17.15).

import type { OsvVuln } from "../../src/checks/osv";

export const LODASH_VULNS: OsvVuln[] = [
  {
    id: "GHSA-35jh-r3h4-6jhm",
    summary: "Command Injection in lodash",
    aliases: ["CVE-2021-23337"],
    severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H" }],
    database_specific: { severity: "HIGH" },
    affected: [{ package: { name: "lodash", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }] }],
  },
  {
    id: "GHSA-p6mc-m468-83gw",
    summary: "Prototype Pollution in lodash",
    aliases: ["CVE-2020-8203"],
    severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:H/A:H" }],
    database_specific: { severity: "HIGH" },
    affected: [{ package: { name: "lodash", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "3.7.0" }, { fixed: "4.17.19" }] }] }],
  },
  {
    id: "GHSA-29mw-wpgm-hmr9",
    summary: "Regular Expression Denial of Service (ReDoS) in lodash",
    aliases: ["CVE-2020-28500"],
    severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L" }],
    database_specific: { severity: "MODERATE" },
    affected: [{ package: { name: "lodash", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "4.0.0" }, { fixed: "4.17.21" }] }] }],
  },
];

function affects(vuln: OsvVuln, name: string, version: string, compare: (a: string, b: string) => number): boolean {
  return (vuln.affected ?? []).some(
    (a) =>
      a.package?.name === name &&
      (a.ranges ?? []).some((r) => {
        const introduced = r.events.find((e) => e.introduced)?.introduced ?? "0";
        const fixed = r.events.find((e) => e.fixed)?.fixed;
        return (introduced === "0" || compare(version, introduced) >= 0) && (!fixed || compare(version, fixed) < 0);
      }),
  );
}

export interface FakeOsv {
  fetch: typeof fetch;
  requests: Array<{ url: string; body: any }>;
}

export function fakeOsv(vulns: OsvVuln[], compare: (a: string, b: string) => number): FakeOsv {
  const requests: FakeOsv["requests"] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    requests.push({ url, body });
    if (url === "https://api.osv.dev/v1/querybatch" && init?.method === "POST") {
      const results = (body.queries as Array<{ package: { name: string; ecosystem: string }; version: string }>).map((q) => {
        const hits = vulns.filter((v) => q.package.ecosystem === "npm" && affects(v, q.package.name, q.version, compare));
        return hits.length ? { vulns: hits.map((v) => ({ id: v.id, modified: "2024-01-01T00:00:00Z" })) } : {};
      });
      return Response.json({ results });
    }
    const m = /^https:\/\/api\.osv\.dev\/v1\/vulns\/(.+)$/.exec(url);
    const vuln = m && vulns.find((v) => v.id === decodeURIComponent(m[1]!));
    return vuln ? Response.json(vuln) : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetch: fetcher, requests };
}
