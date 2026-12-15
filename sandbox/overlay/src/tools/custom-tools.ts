// standards-loop overlay: replaces the template's src/tools/custom-tools.ts.
//
// Two tools for the fix agent. Both call the standards-loop app Worker over a
// service binding (STANDARDS_APP -> the app's `Internal` entrypoint), so the
// agent re-measures with exactly the code the scheduled checks use, on
// Cloudflare Browser Rendering. Keep names and schemas in sync with
// scripts/provision-anthropic.mjs in the app repo.

import { z } from "zod";
import { defineTool, type CustomTool } from "./custom-tools-runtime";

interface StandardsApp {
  runTool(name: string, input: unknown): Promise<string>;
}

const app = (env: unknown) => (env as { STANDARDS_APP?: StandardsApp }).STANDARDS_APP;
const requires = (env: unknown) => Boolean(app(env));

export const CUSTOM_TOOLS: CustomTool[] = [
  defineTool({
    name: "measure_page",
    description:
      "Load a public URL in a real browser several times and return LCP and TTFB in milliseconds for each run. Use it to check a page-speed fix. The URL must be reachable from the internet (a deployed preview), not localhost inside your sandbox.",
    inputSchema: z.object({
      url: z.string().describe("Absolute http(s) URL of the page to measure"),
      runs: z.number().int().min(1).max(10).optional().describe("How many page loads to sample (default 3)"),
      profile: z.enum(["mobile", "desktop"]).optional().describe("Viewport and user agent profile (default mobile)"),
    }),
    requires,
    run: (input, { env }) => app(env)!.runTool("measure_page", input),
  }),
  defineTool({
    name: "run_axe",
    description:
      "Run axe-core against a public URL in a real browser and return the accessibility violations (rule id, impact, help text, example selectors). Use it to check an accessibility fix. The URL must be reachable from the internet, not localhost inside your sandbox.",
    inputSchema: z.object({
      url: z.string().describe("Absolute http(s) URL of the page to scan"),
    }),
    requires,
    run: (input, { env }) => app(env)!.runTool("run_axe", input),
  }),
];
