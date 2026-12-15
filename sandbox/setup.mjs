#!/usr/bin/env node
// Fetch Cloudflare's Claude Managed Agents template at a pinned commit and
// apply the standards-loop overlay to it. The result lands in
// sandbox/upstream (git-ignored) and is deployed from there.
//
//   node sandbox/setup.mjs            # clone + patch + npm install
//   node sandbox/setup.mjs --no-install
//
// Every patch asserts that its anchor exists, so a changed upstream fails
// loudly here instead of deploying something half-patched.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const UPSTREAM = "https://github.com/cloudflare/claude-managed-agents";
const COMMIT = "22d60e7e297e8444a8a581496ce797ef9c49e674";
/** Name of the app Worker in ../wrangler.jsonc. */
const APP_WORKER = "standards-loop";

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, "upstream");
const run = (cmd, args, cwd = target) => execFileSync(cmd, args, { cwd, stdio: "inherit" });

function patch(file, anchor, replacement, label) {
  const path = join(target, file);
  const before = readFileSync(path, "utf8");
  if (before.includes(replacement.trim())) return console.log(`  = ${label} (already applied)`);
  if (!before.includes(anchor)) throw new Error(`${file}: anchor for "${label}" not found. Upstream changed; update sandbox/setup.mjs.`);
  writeFileSync(path, before.replace(anchor, replacement));
  console.log(`  + ${label}`);
}

if (!existsSync(join(target, ".git"))) {
  rmSync(target, { recursive: true, force: true });
  execFileSync("git", ["clone", "--quiet", UPSTREAM, target], { stdio: "inherit" });
}
run("git", ["fetch", "--quiet", "origin", COMMIT]);
run("git", ["checkout", "--quiet", "--force", COMMIT]);
console.log(`Template at ${COMMIT.slice(0, 12)}; applying overlay:`);

// 1. Custom tools and the GitHub token hook are whole files.
cpSync(join(here, "overlay"), target, { recursive: true });
console.log("  + src/tools/custom-tools.ts (measure_page, run_axe)");
console.log("  + src/egress/standards-github.ts");

// 2. Call the hook from the egress path, right after the Anthropic control-plane bypass.
patch(
  "src/egress/handler.ts",
  `import { ANTHROPIC_DEFAULT_BASE_URL } from "../anthropic";`,
  `import { ANTHROPIC_DEFAULT_BASE_URL } from "../anthropic";\nimport { withGitHubToken } from "./standards-github";`,
  "handler.ts: import withGitHubToken",
);
patch(
  "src/egress/handler.ts",
  `  // Deny first — wins over allow lists and any other rule.`,
  `  // standards-loop: add a GitHub installation token to git traffic for the repo being fixed.\n  request = await withGitHubToken(request, env);\n\n  // Deny first — wins over allow lists and any other rule.`,
  "handler.ts: inject GitHub token before policy rules",
);

// 3. Service binding to the app Worker's `Internal` entrypoint.
patch(
  "wrangler.jsonc",
  `  "migrations": [`,
  `  // standards-loop: measurements and GitHub tokens come from the app Worker.\n  "services": [\n    { "binding": "STANDARDS_APP", "service": "${APP_WORKER}", "entrypoint": "Internal" },\n  ],\n  "migrations": [`,
  "wrangler.jsonc: STANDARDS_APP service binding",
);

// 4. The committed wrangler.jsonc carries the template maintainers' KV and D1
//    ids. Blank them so the template's own ensure-kv / ensure-d1 scripts create
//    (or adopt) resources in *your* account on the first `npm run deploy`.
{
  const path = join(target, "wrangler.jsonc");
  const before = readFileSync(path, "utf8");
  const after = before.replace(/("binding": "(?:SECRETS|EGRESS_POLICIES)",\s*"id": ")[0-9a-f]+(")/g, "$1$2").replace(/("database_id": ")[0-9a-f-]+(")/, "$1$2");
  writeFileSync(path, after);
  console.log(after === before ? "  = wrangler.jsonc: resource ids already blank" : "  + wrangler.jsonc: blank KV / D1 ids");
}

if (!process.argv.includes("--no-install")) {
  console.log("Installing template dependencies…");
  run("npm", ["install", "--no-audit", "--no-fund"]);
}
console.log(`\nReady: ${target}\nNext: see DEPLOY.md, "Sandbox Worker".`);
