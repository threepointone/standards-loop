// Lockfile readers: exact (name, version) pairs for OSV. npm is the main path;
// pnpm and yarn (classic and berry) are parsed with small line scanners.

export interface LockedPackage {
  name: string;
  version: string;
}

export type LockfileName = "package-lock.json" | "npm-shrinkwrap.json" | "pnpm-lock.yaml" | "yarn.lock";
export const LOCKFILES: LockfileName[] = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"];

const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function dedupe(packages: LockedPackage[]): LockedPackage[] {
  const seen = new Set<string>();
  return packages.filter((p) => {
    const key = `${p.name}@${p.version}`;
    if (seen.has(key) || !EXACT.test(p.version)) return false;
    seen.add(key);
    return true;
  });
}

export function parsePackageLock(text: string): LockedPackage[] {
  const lock = JSON.parse(text) as {
    packages?: Record<string, { version?: string; name?: string; link?: boolean }>;
    dependencies?: Record<string, LockV1Dep>;
  };
  const out: LockedPackage[] = [];
  if (lock.packages) {
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (!path || entry.link || !entry.version) continue; // "" is the root project
      const at = path.lastIndexOf("node_modules/");
      if (at < 0) continue; // workspace package, not a registry dependency
      out.push({ name: entry.name ?? path.slice(at + "node_modules/".length), version: entry.version });
    }
  } else if (lock.dependencies) {
    const walk = (deps: Record<string, LockV1Dep>) => {
      for (const [name, dep] of Object.entries(deps)) {
        if (dep.version) out.push({ name, version: dep.version });
        if (dep.dependencies) walk(dep.dependencies);
      }
    };
    walk(lock.dependencies);
  }
  return dedupe(out);
}

interface LockV1Dep {
  version?: string;
  dependencies?: Record<string, LockV1Dep>;
}

export function parsePnpmLock(text: string): LockedPackage[] {
  const out: LockedPackage[] = [];
  let inPackages = false;
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) inPackages = /^(packages|snapshots):/.test(line);
    if (!inPackages) continue;
    // v9: "  lodash@4.17.15:"  "  '@scope/x@1.0.0(peer@2)':"   v5/v6: "  /lodash@4.17.15:"  "  /lodash/4.17.15:"
    const m = /^  ['"]?\/?((?:@[^/@'"]+\/)?[^/@'"]+)[@/](\d[^:('"]*)/.exec(line);
    if (m) out.push({ name: m[1]!, version: m[2]!.replace(/_.*$/, "") });
  }
  return dedupe(out);
}

export function parseYarnLock(text: string): LockedPackage[] {
  const out: LockedPackage[] = [];
  let names: string[] = [];
  for (const line of text.split("\n")) {
    if (/^\S.*:\s*$/.test(line) && !line.startsWith("#")) {
      // `"lodash@^4.17.0", lodash@^4.17.15:`  or berry `"lodash@npm:^4.17.15":`
      names = line
        .replace(/:\s*$/, "")
        .split(",")
        .map((s) => s.trim().replace(/^"|"$/g, ""))
        .map((spec) => spec.slice(0, spec.indexOf("@", 1)))
        .filter(Boolean);
      continue;
    }
    const v = /^\s+version:?\s+"?([^"\s]+)"?\s*$/.exec(line);
    if (v && names.length) {
      out.push({ name: names[0]!, version: v[1]! });
      names = [];
    }
  }
  return dedupe(out.filter((p) => p.name !== "__metadata"));
}

export function parseLockfile(name: LockfileName, text: string): LockedPackage[] {
  if (name === "pnpm-lock.yaml") return parsePnpmLock(text);
  if (name === "yarn.lock") return parseYarnLock(text);
  return parsePackageLock(text);
}
