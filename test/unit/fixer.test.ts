import { describe, expect, it } from "vitest";
import { ManagedAgentsFixer, runCustomTool } from "../../src/fix/fixer";
import { buildDescription, buildRubric, fixBranch, type FixRequest } from "../../src/fix/prompt";
import type { Measurer } from "../../src/measure/types";
import { ClaudeGapFiller } from "../../src/standards/compile";
import { parseStandards } from "../../src/standards/parse";
import { fakeAnthropic } from "../fixtures/anthropic";

const standard = parseStandards("site: https://demo.test\n## Pages load fast\nPages load in under 600 ms.\n- pages: /, /slow\n").standards[0]!;
const request: FixRequest = {
  repo: { owner: "acme", repo: "site", defaultBranch: "main" },
  standard,
  site: "https://demo.test",
  evidence: "| https://demo.test/slow | 990 ms | 600 ms |",
  branch: fixBranch(standard.id),
  issueNumber: 12,
  issueUrl: "https://github.com/acme/site/issues/12",
};

const base = { agentId: "agent_01TEST", environmentId: "env_01TEST", budgetCents: 10_000 };
const session = (over: object = {}) => ({ id: "sesn_01TEST", type: "session", status: "idle", metadata: {}, usage: { list_cost: { amount: "1234", currency: "USD" } }, ...over });

describe("ManagedAgentsFixer.start", () => {
  it("self-hosted: budget, outcome rubric, metadata, and no resources", async () => {
    const api = fakeAnthropic((r) => (r.method === "POST" && r.path === "/v1/sessions" ? session({ status: "running" }) : undefined));
    const fixer = new ManagedAgentsFixer(api.client, { ...base, mode: "self_hosted" });
    const started = await fixer.start(request);

    expect(started).toEqual({ sessionId: "sesn_01TEST", url: "https://platform.claude.com/workspaces/default/agents/sessions/sesn_01TEST" });
    expect(api.requests).toHaveLength(1);
    const { body, headers } = api.requests[0]!;
    expect(headers.get("anthropic-beta")).toContain("managed-agents-2026-04-01");
    expect(body.agent).toBe("agent_01TEST");
    expect(body.environment_id).toBe("env_01TEST");
    // $100 as an integer string of cents.
    expect(body.budget).toEqual({ type: "limit", max_list_cost: { amount: "10000", currency: "USD" } });
    expect(body.metadata).toEqual({ app: "standards-loop", repo: "acme/site", standard: "pages-load-fast", issue: "12", branch: "standards/pages-load-fast" });
    // `github_repository` resources are rejected on self-hosted environments.
    expect(body.resources).toBeUndefined();
    expect(body.async_tools).toBeUndefined();
    expect(body.initial_events).toHaveLength(1);
    const [outcome] = body.initial_events;
    expect(outcome).toMatchObject({ type: "user.define_outcome", max_iterations: 3, rubric: { type: "text" } });
    expect(outcome.description).toContain("git clone https://github.com/acme/site.git /workspace/repo");
    expect(outcome.description).toContain("standards/pages-load-fast");
    expect(outcome.description).toContain("990 ms");
    expect(outcome.rubric.content).toContain("at or under 600 ms once this change is deployed");
    expect(outcome.description).toContain("cannot see a server on your localhost");
    expect(outcome.rubric.content).toContain("tests and type checks pass");
  });

  it("cloud: mounts the repo with a token the agent never sees", async () => {
    const api = fakeAnthropic((r) => (r.method === "POST" && r.path === "/v1/sessions" ? session({ status: "running" }) : undefined));
    const fixer = new ManagedAgentsFixer(api.client, { ...base, mode: "cloud", workspace: "wrkspc_1", repoToken: async () => "ghs_fake_scoped" });
    const started = await fixer.start(request);
    expect(started.url).toContain("/workspaces/wrkspc_1/");
    const { body } = api.requests[0]!;
    expect(body.resources).toEqual([
      { type: "github_repository", url: "https://github.com/acme/site", mount_path: "/workspace/repo", authorization_token: "ghs_fake_scoped", checkout: { type: "branch", name: "main" } },
    ]);
    expect(body.initial_events[0].description).toContain("already checked out at /workspace/repo");
    expect(JSON.stringify(body.initial_events)).not.toContain("ghs_fake_scoped");
  });
});

describe("ManagedAgentsFixer.settle", () => {
  const events = (list: object[]) => ({ data: list, next_page: null });
  const idle = (stop: object) => ({ id: "sevt_idle", type: "session.status_idle", processed_at: "2026-01-01T00:00:00Z", stop_reason: stop });
  const message = (text: string) => ({ id: "sevt_msg", type: "agent.message", processed_at: "2026-01-01T00:00:00Z", content: [{ type: "text", text }] });

  it("reports a finished session with the agent's last message, outcome and cost", async () => {
    const api = fakeAnthropic((r) => {
      if (r.path === "/v1/sessions/sesn_01TEST") return session();
      if (r.path === "/v1/sessions/sesn_01TEST/events")
        return events([message("Working on it."), message("Fixed: removed the 900 ms delay."), { id: "sevt_o", type: "span.outcome_evaluation_end", result: "satisfied", processed_at: "x" }, idle({ type: "end_turn" })]);
    });
    const status = await new ManagedAgentsFixer(api.client, { ...base, mode: "self_hosted" }).settle("sesn_01TEST");
    expect(status).toEqual({ state: "done", report: "Fixed: removed the 900 ms delay.", outcome: "satisfied", costUsd: "12.34" });
    expect(api.requests[1]!.query.get("order")).toBe("asc");
  });

  it("treats a still-running session as running without listing events", async () => {
    const api = fakeAnthropic((r) => (r.path === "/v1/sessions/sesn_01TEST" ? session({ status: "running" }) : undefined));
    expect(await new ManagedAgentsFixer(api.client, { ...base, mode: "cloud" }).settle("sesn_01TEST")).toEqual({ state: "running" });
    expect(api.requests).toHaveLength(1);
  });

  it("recognises a budget stop", async () => {
    const api = fakeAnthropic((r) => {
      if (r.path === "/v1/sessions/sesn_01TEST") return session({ usage: { list_cost: { amount: "10003", currency: "USD" } } });
      if (r.path.endsWith("/events")) return events([message("Halfway there."), idle({ type: "budget_reached" })]);
    });
    expect(await new ManagedAgentsFixer(api.client, { ...base, mode: "self_hosted" }).settle("sesn_01TEST")).toEqual({ state: "budget", report: "Halfway there.", costUsd: "100.03" });
  });

  it("cloud: answers pending measure_page / run_axe calls and keeps the session going", async () => {
    const api = fakeAnthropic((r) => {
      if (r.method === "GET" && r.path === "/v1/sessions/sesn_01TEST") return session();
      if (r.method === "GET" && r.path.endsWith("/events"))
        return events([
          { id: "sevt_done", type: "agent.custom_tool_use", name: "run_axe", input: { url: "https://old.test" }, evaluated_permission: "allow", processed_at: "x" },
          { id: "sevt_r", type: "user.custom_tool_result", custom_tool_use_id: "sevt_done", processed_at: "x" },
          { id: "sevt_a", type: "agent.custom_tool_use", name: "measure_page", input: { url: "http://localhost:8787/slow", runs: 2 }, evaluated_permission: "allow", processed_at: "x" },
          { id: "sevt_b", type: "agent.custom_tool_use", name: "run_axe", input: { url: "not-a-url" }, evaluated_permission: "allow", processed_at: "x" },
          { id: "sevt_c", type: "agent.custom_tool_use", name: "run_axe", input: { url: "https://x.test" }, evaluated_permission: "deny", processed_at: "x" },
          idle({ type: "requires_action", event_ids: ["sevt_a", "sevt_b", "sevt_c"] }),
        ]);
      if (r.method === "POST" && r.path.endsWith("/events")) return { data: [] };
    });
    let closed = 0;
    const measurer: Measurer = {
      measurePage: async (_url, o) => Array.from({ length: o.runs }, () => ({ status: 200, ttfbMs: 20, lcpMs: 80 })),
      runAxe: async () => [],
      close: async () => void closed++,
    };
    const status = await new ManagedAgentsFixer(api.client, { ...base, mode: "cloud", measurer: () => measurer }).settle("sesn_01TEST");
    expect(status).toEqual({ state: "running" });
    expect(closed).toBe(1);
    const sent = api.requests.find((r) => r.method === "POST")!;
    expect(sent.path).toBe("/v1/sessions/sesn_01TEST/events");
    expect(sent.body.events).toEqual([
      {
        type: "user.custom_tool_result",
        custom_tool_use_id: "sevt_a",
        content: [{ type: "text", text: JSON.stringify({ url: "http://localhost:8787/slow", profile: "mobile", samples: [{ status: 200, ttfbMs: 20, lcpMs: 80 }, { status: 200, ttfbMs: 20, lcpMs: 80 }] }) }],
        is_error: false,
      },
      { type: "user.custom_tool_result", custom_tool_use_id: "sevt_b", content: [{ type: "text", text: "url must be an absolute http(s) URL" }], is_error: true },
      // sevt_c was denied by the platform: no result is sent for it.
    ]);
  });

  it("self-hosted: leaves pending tool calls to the sandbox", async () => {
    const api = fakeAnthropic((r) => {
      if (r.path === "/v1/sessions/sesn_01TEST") return session();
      if (r.path.endsWith("/events")) return events([{ id: "sevt_a", type: "agent.custom_tool_use", name: "run_axe", input: { url: "https://x.test" }, processed_at: "x" }, idle({ type: "requires_action", event_ids: ["sevt_a"] })]);
    });
    expect(await new ManagedAgentsFixer(api.client, { ...base, mode: "self_hosted" }).settle("sesn_01TEST")).toEqual({ state: "running" });
    expect(api.requests.some((r) => r.method === "POST")).toBe(false);
  });

  it("reports a terminated session with no message as failed", async () => {
    const api = fakeAnthropic((r) => {
      if (r.path === "/v1/sessions/sesn_01TEST") return session({ status: "terminated" });
      if (r.path.endsWith("/events")) return events([{ id: "sevt_e", type: "session.error", error: { type: "unknown_error", message: "sandbox unavailable" }, processed_at: "x" }]);
    });
    expect(await new ManagedAgentsFixer(api.client, { ...base, mode: "self_hosted" }).settle("sesn_01TEST")).toEqual({ state: "failed", report: "sandbox unavailable" });
  });
});

describe("prompt", () => {
  it("writes kind-specific rubrics", () => {
    const [cve, a11y] = parseStandards("## Deps\nPatched.\n- feed: osv\n\n## A11y\nNo serious or critical axe violations.\n- pages: /bad\n").standards;
    expect(buildRubric({ ...request, standard: cve! })).toContain("severity high or above");
    expect(buildRubric({ ...request, standard: a11y! })).toContain("zero violations at impact serious or critical");
    expect(buildDescription({ ...request, standard: a11y! }, "self_hosted")).toContain("`run_axe`");
    expect(buildDescription(request, "self_hosted")).toContain("never ask for or look for a token");
  });

  it("validates custom tool input", async () => {
    const measurer: Measurer = { measurePage: async () => [], runAxe: async () => [] };
    await expect(runCustomTool(measurer, "measure_page", { url: "file:///etc/passwd" })).rejects.toThrow(/absolute http/);
    await expect(runCustomTool(measurer, "rm_rf", { url: "https://x.test" })).rejects.toThrow(/unknown tool/);
    expect(await runCustomTool(measurer, "run_axe", { url: "https://x.test" })).toEqual({ url: "https://x.test", violations: [] });
  });
});

describe("ClaudeGapFiller", () => {
  it("asks for structured output and returns only the ids it was asked about", async () => {
    const gaps = parseStandards("## Copy is friendly\nErrors are warm.\n").standards;
    const answer = { standards: [{ id: "copy-is-friendly", kind: "agent", threshold_ms: null, metric: null, impacts: null, min_severity: null, rubric: "- Names what went wrong" }, { id: "invented", kind: "cve", threshold_ms: null, metric: null, impacts: null, min_severity: null, rubric: null }] };
    const api = fakeAnthropic((r) =>
      r.path === "/v1/messages"
        ? { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer) }], usage: { input_tokens: 1, output_tokens: 1 } }
        : undefined,
    );
    const fills = await new ClaudeGapFiller(api.client, "claude-haiku-5-5").fill("## Copy is friendly\nErrors are warm.\n", gaps);
    expect(fills.map((f) => f.id)).toEqual(["copy-is-friendly"]);
    const { body } = api.requests[0]!;
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.output_config.format.type).toBe("json_schema");
    expect(body.output_config.format.schema.properties.standards.items.additionalProperties).toBe(false);
    expect(body.messages[0].content).toContain("copy-is-friendly");
    expect(body.temperature).toBeUndefined();
  });

  it("throws on a refusal or truncation so the caller keeps the deterministic result", async () => {
    const api = fakeAnthropic(() => ({ id: "msg_1", type: "message", role: "assistant", model: "m", stop_reason: "max_tokens", content: [{ type: "text", text: "{" }], usage: { input_tokens: 1, output_tokens: 1 } }));
    await expect(new ClaudeGapFiller(api.client, "claude-haiku-5-5").fill("x", [])).rejects.toThrow(/max_tokens/);
  });
});
