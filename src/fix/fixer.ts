// The agent step, behind one interface. `ManagedAgentsFixer` covers both
// environment kinds:
//   - self_hosted: the sandbox runs on Cloudflare (see sandbox/); the agent
//     clones the repo itself and GitHub auth is injected at egress.
//   - cloud: Anthropic hosts the sandbox; the repo is mounted with a
//     `github_repository` resource and this Worker answers the custom tools.

import type Anthropic from "@anthropic-ai/sdk";
import type { Measurer } from "../measure/types";
import { buildDescription, buildRubric, WORKDIR, type FixRequest } from "./prompt";

export interface FixSession {
  sessionId: string;
  url: string;
}

export type FixStatus =
  /** Still working, or re-started after we answered a tool call. */
  | { state: "running" }
  /** Finished its turn. `report` is the agent's final message. */
  | { state: "done"; report: string; outcome: string | null; costUsd: string | null }
  /** Stopped at the per-session budget. */
  | { state: "budget"; report: string; costUsd: string | null }
  /** Session ended or errored without a usable report. */
  | { state: "failed"; report: string };

export interface Fixer {
  start(request: FixRequest): Promise<FixSession>;
  /** Called when the session goes idle or terminates. May answer pending tool calls. */
  settle(sessionId: string): Promise<FixStatus>;
}

export interface ManagedAgentsFixerConfig {
  mode: "self_hosted" | "cloud";
  agentId: string;
  environmentId: string;
  /** Per-session hard cap, in US cents. */
  budgetCents: number;
  /** Console workspace slug for trace links. */
  workspace?: string;
  /** cloud mode: mints the token for the `github_repository` resource. */
  repoToken?: (request: FixRequest) => Promise<string>;
  /** cloud mode: answers `measure_page` / `run_axe` custom tool calls. */
  measurer?: () => Measurer;
  maxIterations?: number;
}

export const CUSTOM_TOOL_NAMES = ["measure_page", "run_axe"] as const;

export class ManagedAgentsFixer implements Fixer {
  constructor(
    private client: Anthropic,
    private config: ManagedAgentsFixerConfig,
  ) {}

  async start(request: FixRequest): Promise<FixSession> {
    const { owner, repo, defaultBranch } = request.repo;
    const cloud = this.config.mode === "cloud";
    if (cloud && !this.config.repoToken) throw new Error("cloud mode needs repoToken");

    const session = await this.client.beta.sessions.create({
      agent: this.config.agentId,
      environment_id: this.config.environmentId,
      title: `standards-loop: ${owner}/${repo} · ${request.standard.title}`.slice(0, 200),
      metadata: {
        app: "standards-loop",
        repo: `${owner}/${repo}`,
        standard: request.standard.id,
        issue: String(request.issueNumber),
        branch: request.branch,
      },
      // Hard, platform-enforced cap on this session's list-priced spend.
      budget: { type: "limit", max_list_cost: { amount: String(this.config.budgetCents), currency: "USD" } },
      // Self-hosted environments reject `github_repository`; there the agent clones the repo itself.
      ...(cloud
        ? {
            resources: [
              {
                type: "github_repository" as const,
                url: `https://github.com/${owner}/${repo}`,
                mount_path: WORKDIR,
                authorization_token: await this.config.repoToken!(request),
                checkout: { type: "branch" as const, name: defaultBranch },
              },
            ],
          }
        : {}),
      // One deliverable (a pushed fix), so the session is driven by an outcome:
      // a separate grader scores each iteration against the rubric.
      initial_events: [
        {
          type: "user.define_outcome",
          description: buildDescription(request, this.config.mode),
          rubric: { type: "text", content: buildRubric(request) },
          max_iterations: this.config.maxIterations ?? 3,
        },
      ],
      // async_tools is left off on purpose: this client is webhook-driven and
      // relies on `session.status_idled` firing for every pending tool call.
    });
    return {
      sessionId: session.id,
      url: `https://platform.claude.com/workspaces/${this.config.workspace ?? "default"}/agents/sessions/${session.id}`,
    };
  }

  async settle(sessionId: string): Promise<FixStatus> {
    const session = await this.client.beta.sessions.retrieve(sessionId);
    if (session.status === "running" || session.status === "rescheduling") return { state: "running" };

    let lastMessage = "";
    let lastError = "";
    let stopReason: { type: string; event_ids?: string[] } | null = null;
    let outcome: string | null = null;
    const toolUses = new Map<string, { name: string; input: unknown; permission: string | undefined }>();
    const answered = new Set<string>();

    for await (const event of this.client.beta.sessions.events.list(sessionId, { order: "asc" })) {
      switch (event.type) {
        case "agent.message": {
          const text = event.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim();
          if (text) lastMessage = text;
          break;
        }
        case "agent.custom_tool_use":
          toolUses.set(event.id, { name: event.name, input: event.input, permission: event.evaluated_permission ?? undefined });
          break;
        case "user.custom_tool_result":
          answered.add(event.custom_tool_use_id);
          break;
        case "session.status_idle":
          stopReason = event.stop_reason as { type: string; event_ids?: string[] };
          break;
        case "session.status_running":
          stopReason = null;
          break;
        case "session.error":
          lastError = event.error?.message ?? "session error";
          break;
        case "span.outcome_evaluation_end":
          outcome = event.result;
          break;
      }
    }

    const costUsd = formatCost(session.usage as { list_cost?: { amount?: string } } | undefined);
    const report = lastMessage || lastError || "(the agent left no message)";

    if (session.status === "terminated") {
      return lastMessage ? { state: "done", report, outcome, costUsd } : { state: "failed", report };
    }
    if (stopReason?.type === "budget_reached") return { state: "budget", report, costUsd };
    if (stopReason?.type === "requires_action") {
      const pending = (stopReason.event_ids ?? []).filter((id) => toolUses.has(id) && !answered.has(id));
      if (pending.length > 0 && this.config.measurer) {
        await this.answerTools(sessionId, pending.map((id) => ({ id, ...toolUses.get(id)! })));
        return { state: "running" };
      }
      // Someone else (the self-hosted sandbox) answers tool calls; nothing to do yet.
      return { state: "running" };
    }
    return { state: "done", report, outcome, costUsd };
  }

  private async answerTools(sessionId: string, calls: Array<{ id: string; name: string; input: unknown; permission: string | undefined }>) {
    const measurer = this.config.measurer!();
    const events: Array<{
      type: "user.custom_tool_result";
      custom_tool_use_id: string;
      content: Array<{ type: "text"; text: string }>;
      is_error: boolean;
    }> = [];
    try {
      for (const call of calls) {
        // Run only calls the platform marked as allowed (or that carry no evaluation at all).
        if (call.permission !== undefined && call.permission !== "allow") continue;
        let text: string;
        let isError = false;
        try {
          text = JSON.stringify(await runCustomTool(measurer, call.name, call.input));
        } catch (error) {
          isError = true;
          text = error instanceof Error ? error.message : String(error);
        }
        events.push({ type: "user.custom_tool_result", custom_tool_use_id: call.id, content: [{ type: "text", text }], is_error: isError });
      }
    } finally {
      await measurer.close?.();
    }
    if (events.length > 0) await this.client.beta.sessions.events.send(sessionId, { events });
  }
}

/** Shared by the cloud-mode answer path and the RPC entrypoint the sandbox calls. */
export async function runCustomTool(measurer: Measurer, name: string, input: unknown): Promise<unknown> {
  const args = (input ?? {}) as { url?: unknown; runs?: unknown; profile?: unknown };
  if (typeof args.url !== "string" || !/^https?:\/\//i.test(args.url)) throw new Error("url must be an absolute http(s) URL");
  if (name === "measure_page") {
    const runs = Math.min(Math.max(Number(args.runs) || 3, 1), 10);
    const profile = args.profile === "desktop" ? "desktop" : "mobile";
    const samples = await measurer.measurePage(args.url, { runs, profile });
    return { url: args.url, profile, samples };
  }
  if (name === "run_axe") {
    return { url: args.url, violations: await measurer.runAxe(args.url) };
  }
  throw new Error(`unknown tool ${name}`);
}

function formatCost(usage: { list_cost?: { amount?: string } } | undefined): string | null {
  const cents = Number(usage?.list_cost?.amount);
  return Number.isFinite(cents) ? (cents / 100).toFixed(2) : null;
}
