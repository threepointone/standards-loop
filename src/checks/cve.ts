import type { CompiledStandard } from "../standards/types";
import { errorMessage } from "./latency";
import { LOCKFILES, parseLockfile, type LockedPackage, type LockfileName } from "./lockfile";
import { queryOsv, SEVERITY_RANK, type Advisory } from "./osv";
import type { CheckResult } from "./types";

export interface CveDeps {
  /** Read a file from the repo's default branch; null if absent. */
  readFile(path: string): Promise<string | null>;
  fetch?: typeof fetch;
}

export async function checkCve(standard: CompiledStandard, deps: CveDeps): Promise<CheckResult> {
  const spec = standard.cve!;
  const base = { standardId: standard.id, kind: "cve" as const };
  let lockfile: LockfileName | null = null;
  let packages: LockedPackage[] = [];
  try {
    for (const name of LOCKFILES) {
      const text = await deps.readFile(name);
      if (text === null) continue;
      lockfile = name;
      packages = parseLockfile(name, text);
      break;
    }
  } catch (error) {
    return { ...base, ok: true, summary: "could not read lockfile", evidence: errorMessage(error), data: {}, error: errorMessage(error) };
  }
  if (!lockfile) {
    return { ...base, ok: true, summary: "no lockfile found", evidence: `Looked for ${LOCKFILES.join(", ")} at the repo root.`, data: {}, error: "no lockfile" };
  }

  let direct = new Set<string>();
  try {
    const manifest = await deps.readFile("package.json");
    if (manifest) {
      const pkg = JSON.parse(manifest) as Record<string, Record<string, string> | undefined>;
      direct = new Set(["dependencies", "devDependencies", "optionalDependencies"].flatMap((k) => Object.keys(pkg[k] ?? {})));
    }
  } catch {
    // package.json is only used to label direct dependencies.
  }

  let all: Advisory[];
  try {
    all = await queryOsv(packages, deps.fetch);
  } catch (error) {
    return { ...base, ok: true, summary: "OSV query failed", evidence: errorMessage(error), data: {}, error: errorMessage(error) };
  }

  const min = SEVERITY_RANK[spec.minSeverity];
  const advisories = all
    .filter((a) => SEVERITY_RANK[a.severity] >= min)
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.package.localeCompare(b.package));
  const affected = [...new Set(advisories.map((a) => `${a.package}@${a.version}`))];
  /** Every advisory has a fix that is a patch-level bump: eligible for auto-merge. */
  const patchOnly = advisories.length > 0 && advisories.every((a) => a.patchBump);

  const evidence =
    advisories.length === 0
      ? `Checked ${packages.length} package(s) from \`${lockfile}\` against OSV. No advisories at severity ${spec.minSeverity} or above (${all.length} below the bar).`
      : [
          `Checked ${packages.length} package(s) from \`${lockfile}\` against OSV, severity ${spec.minSeverity} and up.`,
          "",
          "| Package | Installed | Advisory | Severity | Fixed in | Direct? |",
          "|---|---|---|---|---|---|",
          ...advisories.map(
            (a) =>
              `| ${a.package} | ${a.version} | [${a.id}](${a.url}) ${a.summary.replace(/\|/g, "\\|")} | ${a.severity} | ${a.fixedIn ?? "no fix listed"}${a.patchBump ? " (patch)" : ""} | ${direct.has(a.package) ? "yes" : "transitive"} |`,
          ),
        ].join("\n");

  return {
    ...base,
    ok: advisories.length === 0,
    summary:
      advisories.length === 0
        ? `no ${spec.minSeverity}+ advisories across ${packages.length} package(s)`
        : `${advisories.length} advisory(ies) at ${spec.minSeverity}+ affecting ${affected.join(", ")}`,
    evidence,
    data: { lockfile, packages: packages.length, advisories, patchOnly },
  };
}
