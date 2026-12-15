// OSV.dev client: batch query for exact versions, then hydrate each advisory.
// https://google.github.io/osv.dev/post-v1-querybatch/

import type { Severity } from "../standards/types";
import type { LockedPackage } from "./lockfile";

export interface OsvVuln {
  id: string;
  summary?: string;
  details?: string;
  aliases?: string[];
  severity?: Array<{ type: string; score: string }>;
  database_specific?: { severity?: string };
  affected?: Array<{
    package?: { name?: string; ecosystem?: string };
    ranges?: Array<{ type: string; events: Array<{ introduced?: string; fixed?: string; last_affected?: string }> }>;
    database_specific?: { severity?: string };
  }>;
}

export interface Advisory {
  package: string;
  version: string;
  id: string;
  aliases: string[];
  summary: string;
  severity: Severity | "unknown";
  /** Lowest fixed version above the installed one, if the advisory names one. */
  fixedIn: string | null;
  /** True when `fixedIn` has the same major.minor as the installed version. */
  patchBump: boolean;
  url: string;
}

const OSV = "https://api.osv.dev";
const BATCH = 500;

export const SEVERITY_RANK: Record<Severity | "unknown", number> = { unknown: 0, low: 1, moderate: 2, high: 3, critical: 4 };

export async function queryOsv(packages: LockedPackage[], fetcher: typeof fetch = fetch, ecosystem = "npm"): Promise<Advisory[]> {
  const hits: Array<{ pkg: LockedPackage; id: string }> = [];
  for (let i = 0; i < packages.length; i += BATCH) {
    const slice = packages.slice(i, i + BATCH);
    let pending = slice.map((pkg, index) => ({ pkg, index, pageToken: undefined as string | undefined }));
    // Each query can paginate independently; loop until no page tokens remain.
    for (let guard = 0; pending.length > 0 && guard < 10; guard++) {
      const response = await fetcher(`${OSV}/v1/querybatch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          queries: pending.map((p) => ({
            package: { name: p.pkg.name, ecosystem },
            version: p.pkg.version,
            ...(p.pageToken ? { page_token: p.pageToken } : {}),
          })),
        }),
      });
      if (!response.ok) throw new Error(`OSV querybatch failed: ${response.status}`);
      const body = (await response.json()) as { results: Array<{ vulns?: Array<{ id: string }>; next_page_token?: string }> };
      const next: typeof pending = [];
      body.results.forEach((result, n) => {
        const p = pending[n]!;
        for (const v of result.vulns ?? []) hits.push({ pkg: p.pkg, id: v.id });
        if (result.next_page_token) next.push({ ...p, pageToken: result.next_page_token });
      });
      pending = next;
    }
  }

  const details = new Map<string, OsvVuln>();
  const ids = [...new Set(hits.map((h) => h.id))];
  for (let i = 0; i < ids.length; i += 10) {
    await Promise.all(
      ids.slice(i, i + 10).map(async (id) => {
        const response = await fetcher(`${OSV}/v1/vulns/${encodeURIComponent(id)}`);
        if (!response.ok) throw new Error(`OSV vulns/${id} failed: ${response.status}`);
        details.set(id, (await response.json()) as OsvVuln);
      }),
    );
  }

  return hits.map(({ pkg, id }) => toAdvisory(pkg, details.get(id) ?? { id }));
}

export function toAdvisory(pkg: LockedPackage, vuln: OsvVuln): Advisory {
  const fixedIn = lowestFixAbove(pkg, vuln);
  return {
    package: pkg.name,
    version: pkg.version,
    id: vuln.id,
    aliases: vuln.aliases ?? [],
    summary: vuln.summary ?? (vuln.details ?? "").split("\n")[0]!.slice(0, 140),
    severity: severityOf(vuln),
    fixedIn,
    patchBump: fixedIn !== null && sameMinor(pkg.version, fixedIn),
    url: `https://osv.dev/vulnerability/${vuln.id}`,
  };
}

export function severityOf(vuln: OsvVuln): Severity | "unknown" {
  const label = (vuln.database_specific?.severity ?? vuln.affected?.find((a) => a.database_specific?.severity)?.database_specific?.severity ?? "").toLowerCase();
  if (label === "low" || label === "moderate" || label === "high" || label === "critical") return label;
  if (label === "medium") return "moderate";
  const v3 = vuln.severity?.find((s) => s.type === "CVSS_V3");
  const score = v3 ? cvss3BaseScore(v3.score) : null;
  if (score === null) return "unknown";
  if (score >= 9) return "critical";
  if (score >= 7) return "high";
  if (score >= 4) return "moderate";
  if (score > 0) return "low";
  return "unknown";
}

/** CVSS v3.0/3.1 base score from a vector string. Returns null if the vector is malformed. */
export function cvss3BaseScore(vector: string): number | null {
  const m: Record<string, string> = {};
  for (const part of vector.split("/")) {
    const [k, v] = part.split(":");
    if (k && v) m[k] = v;
  }
  const AV = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }[m["AV"] ?? ""];
  const AC = { L: 0.77, H: 0.44 }[m["AC"] ?? ""];
  const UI = { N: 0.85, R: 0.62 }[m["UI"] ?? ""];
  const changed = m["S"] === "C";
  const PR = changed ? { N: 0.85, L: 0.68, H: 0.5 }[m["PR"] ?? ""] : { N: 0.85, L: 0.62, H: 0.27 }[m["PR"] ?? ""];
  const cia = { H: 0.56, L: 0.22, N: 0 } as Record<string, number>;
  const C = cia[m["C"] ?? ""], I = cia[m["I"] ?? ""], A = cia[m["A"] ?? ""];
  if ([AV, AC, UI, PR, C, I, A].some((x) => x === undefined) || (m["S"] !== "U" && m["S"] !== "C")) return null;
  const iss = 1 - (1 - C!) * (1 - I!) * (1 - A!);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15) : 6.42 * iss;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * AV! * AC! * PR! * UI!;
  const raw = changed ? Math.min(1.08 * (impact + exploitability), 10) : Math.min(impact + exploitability, 10);
  return Math.ceil(raw * 10 - 1e-9) / 10;
}

function parseSemver(v: string): [number, number, number, string] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ""] : null;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a), pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] as number) - (pb[i] as number);
  if (pa[3] === pb[3]) return 0;
  if (!pa[3]) return 1; // release > prerelease
  if (!pb[3]) return -1;
  return pa[3].localeCompare(pb[3], undefined, { numeric: true });
}

function sameMinor(a: string, b: string): boolean {
  const pa = parseSemver(a), pb = parseSemver(b);
  return !!pa && !!pb && pa[0] === pb[0] && pa[1] === pb[1];
}

function lowestFixAbove(pkg: LockedPackage, vuln: OsvVuln): string | null {
  const fixes: string[] = [];
  for (const affected of vuln.affected ?? []) {
    if (affected.package?.name && affected.package.name !== pkg.name) continue;
    for (const range of affected.ranges ?? []) {
      if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") continue;
      for (const event of range.events) {
        if (event.fixed && compareSemver(event.fixed, pkg.version) > 0) fixes.push(event.fixed);
      }
    }
  }
  return fixes.sort(compareSemver)[0] ?? null;
}
