// Copy axe-core's browser bundle next to the Worker source as a .txt file so
// wrangler bundles it as a text module (it is injected into pages, never run
// in the Worker). Runs on `npm install` and before every wrangler build.
import { copyFileSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const source = require.resolve("axe-core/axe.min.js");
const target = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "measure", "axe.min.txt");
if (!existsSync(target) || statSync(target).size !== statSync(source).size) copyFileSync(source, target);
