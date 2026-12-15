// The fix agent's definition: created once by `npm run provision`, then
// referenced by id from every session. Kept in the app source so the custom
// tool schemas are type-checked next to the code that answers them.

import type Anthropic from "@anthropic-ai/sdk";

type AgentCreateParams = Anthropic.Beta.AgentCreateParams;
type EnvironmentCreateParams = Anthropic.Beta.EnvironmentCreateParams;

export const DEFAULT_FIX_MODEL = "claude-opus-5-5";

export const FIX_AGENT_SYSTEM = `You fix one failing engineering standard in a git repository and push the fix to a branch. A separate system measures the standard in production, opens the pull request from your branch, and re-measures after deploy, so your job ends when a correct, minimal fix is pushed.

How to work:
- Find the actual cause before changing anything. Read the code that serves the failing pages or declares the failing dependency.
- Make the smallest change that makes the standard hold. No unrelated cleanups, no new dependencies unless the fix needs one.
- Never make a check pass by weakening it: do not edit STANDARDS.md or .standards/compiled.json, do not special-case user agents or checker traffic, do not hide elements from accessibility tools instead of fixing them.
- Run the project's tests and type checks before pushing.
- Each bash call starts in a fresh shell: use absolute paths or \`cd /workspace/repo && ...\` in every command rather than relying on an earlier cd or export.
- GitHub authentication is handled outside your sandbox. Use plain https remotes. Never look for, print or ask for credentials.
- If you cannot fix it, do not push a partial change. Say exactly what blocked you.`;

export function fixAgentParams(model: string = DEFAULT_FIX_MODEL): AgentCreateParams {
  return {
    name: "standards-loop fixer",
    description: "Fixes one failing standard from a repo's STANDARDS.md and pushes a branch.",
    model,
    system: FIX_AGENT_SYSTEM,
    tools: [
      {
        type: "agent_toolset_20260401",
        // Nobody is watching these runs, so nothing may pause for approval:
        // sandbox tools run automatically. The sandbox, its egress policy and
        // the repo-scoped token are the boundary.
        default_config: { enabled: true, permission_policy: { type: "always_allow" } },
        configs: [
          // These run on Anthropic's servers, outside the egress policy. The job does not need the web.
          { name: "web_fetch", enabled: false },
          { name: "web_search", enabled: false },
        ],
      },
      {
        type: "custom",
        name: "measure_page",
        description:
          "Load a public URL in a real browser several times and return LCP and TTFB in milliseconds for each run. Use it to check a page-speed fix. The URL must be reachable from the internet (a deployed preview), not localhost inside your sandbox.",
        input_schema: {
          type: "object",
          properties: {
            url: { type: "string", description: "Absolute http(s) URL of the page to measure" },
            runs: { type: "integer", minimum: 1, maximum: 10, description: "How many page loads to sample (default 3)" },
            profile: { type: "string", enum: ["mobile", "desktop"], description: "Viewport and user agent profile (default mobile)" },
          },
          required: ["url"],
        },
        permission_policy: { type: "always_allow" },
      },
      {
        type: "custom",
        name: "run_axe",
        description:
          "Run axe-core against a public URL in a real browser and return the accessibility violations (rule id, impact, help text, example selectors). Use it to check an accessibility fix. The URL must be reachable from the internet, not localhost inside your sandbox.",
        input_schema: {
          type: "object",
          properties: { url: { type: "string", description: "Absolute http(s) URL of the page to scan" } },
          required: ["url"],
        },
        permission_policy: { type: "always_allow" },
      },
    ],
    metadata: { app: "standards-loop" },
  };
}

/** Anthropic-hosted sandbox for FIX_MODE=cloud: package registries only, plus GitHub through the repo resource's git proxy. */
export function cloudEnvironmentParams(): EnvironmentCreateParams {
  return {
    name: "standards-loop-cloud",
    config: {
      type: "cloud",
      networking: { type: "limited", allow_package_managers: true, allow_mcp_servers: false, allowed_hosts: [] },
    },
    metadata: { app: "standards-loop" },
  };
}
