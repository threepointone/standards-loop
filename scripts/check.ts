// Run a STANDARDS.md against a site from your machine, with local Chromium
// (Playwright) instead of Browser Rendering. No GitHub, no agents: it prints
// what the app would find.
//
//   npm run check -- --standards ../standards-loop-demo/STANDARDS.md --site http://localhost:8787
//   npm run check -- --standards ./STANDARDS.md --only pages-load-fast
//
// --repo <dir> is where lockfiles are read from (default: the STANDARDS.md directory).

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { runCheck } from "../src/checks/run";
import { createPlaywrightMeasurer } from "../src/measure/playwright";
import type { Measurer } from "../src/measure/types";
import { parseStandards } from "../src/standards/parse";

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const standardsPath = resolve(flag("standards") ?? "STANDARDS.md");
const repoDir = resolve(flag("repo") ?? dirname(standardsPath));
const compiled = parseStandards(readFileSync(standardsPath, "utf8"));
const baseUrl = flag("site") ?? compiled.site;
const only = flag("only");

let measurer: Measurer | null = null;
let failed = 0;
try {
  for (const standard of compiled.standards) {
    if (only && standard.id !== only) continue;
    const result = await runCheck(standard, { baseUrl }, {
      measurer: () => (measurer ??= createPlaywrightMeasurer()),
      readFile: async (path) => (existsSync(resolve(repoDir, path)) ? readFileSync(resolve(repoDir, path), "utf8") : null),
    });
    const mark = result.error ? "SKIP" : result.ok ? "PASS" : "FAIL";
    if (mark === "FAIL") failed++;
    console.log(`\n${mark}  ${standard.title} [${standard.kind}]\n      ${result.summary}\n\n${result.evidence}\n`);
  }
} finally {
  await (measurer as Measurer | null)?.close?.();
}
process.exit(failed ? 1 : 0);
