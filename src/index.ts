// standards-loop: the Worker is the GitHub App.
//
//   POST /webhooks/github     GitHub App webhooks (push, pull_request, deployment_status, installation*)
//   POST /webhooks/anthropic  Claude Managed Agents webhooks (session went idle / terminated)
//   GET  /                    liveness
//   /admin/*                  optional, bearer-protected: status and manual runs
//
// The named `Internal` entrypoint is reachable only over a service binding
// (the sandbox Worker uses it for measurements and for GitHub tokens).

import Anthropic from "@anthropic-ai/sdk";
import { getAgentByName } from "agents";
import { WorkerEntrypoint } from "cloudflare:workers";
import { repoKey, type AppEnv } from "./env";
import { runCustomTool } from "./fix/fixer";
import { timingSafeEqual, verifyGitHubSignature } from "./github/webhook";
import axeSource from "./measure/axe.min.txt";
import { createCloudflareMeasurer } from "./measure/cloudflare";
import type { RepoAgent, Task } from "./repo-agent";

export { RepoAgent } from "./repo-agent";

function agentFor(env: AppEnv, owner: string, repo: string) {
  return getAgentByName<AppEnv, RepoAgent>(env.RepoAgent, repoKey(owner, repo));
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

export default {
  async fetch(request: Request, env: AppEnv): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/webhooks/github") return await githubWebhook(request, env);
      if (request.method === "POST" && url.pathname === "/webhooks/anthropic") return await anthropicWebhook(request, env);
      if (url.pathname.startsWith("/admin/")) return await admin(request, env, url);
      if (request.method === "GET" && url.pathname === "/") return json({ name: "standards-loop", ok: true });
      return json({ error: "not found" }, 404);
    } catch (error) {
      console.error(error);
      return json({ error: "internal error" }, 500);
    }
  },
} satisfies ExportedHandler<AppEnv>;

// ---- GitHub -----------------------------------------------------------------

interface GitHubRepoPayload {
  name: string;
  full_name: string;
  default_branch?: string;
  owner?: { login: string };
}

export async function githubWebhook(request: Request, env: AppEnv): Promise<Response> {
  const body = await request.text();
  if (!env.GITHUB_WEBHOOK_SECRET || !(await verifyGitHubSignature(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get("x-hub-signature-256")))) {
    return json({ error: "bad signature" }, 401);
  }
  const event = request.headers.get("x-github-event") ?? "";
  const payload = JSON.parse(body) as Record<string, any>;
  const installationId: number | undefined = payload.installation?.id;

  const split = (fullName: string) => {
    const [owner, repo] = fullName.split("/") as [string, string];
    return { owner, repo };
  };

  if (event === "installation" || event === "installation_repositories") {
    const added: Array<{ full_name: string }> =
      event === "installation" ? (payload.action === "created" ? (payload.repositories ?? []) : []) : (payload.repositories_added ?? []);
    const removed: Array<{ full_name: string }> =
      event === "installation" ? (payload.action === "deleted" ? (payload.repositories ?? []) : []) : (payload.repositories_removed ?? []);
    for (const r of added) {
      const { owner, repo } = split(r.full_name);
      await (await agentFor(env, owner, repo)).init({ owner, repo, installationId: installationId! });
    }
    for (const r of removed) {
      const { owner, repo } = split(r.full_name);
      await (await agentFor(env, owner, repo)).uninstall();
    }
    return json({ ok: true, added: added.length, removed: removed.length });
  }

  const repository = payload.repository as GitHubRepoPayload | undefined;
  if (!repository || !installationId) return json({ ok: true, ignored: event });
  const { owner, repo } = split(repository.full_name);
  const agent = await agentFor(env, owner, repo);
  // Events can arrive for repos installed before this Worker existed.
  if (!(await agent.isInitialised())) await agent.init({ owner, repo, installationId });

  let task: Task | null = null;
  if (event === "push") {
    if (payload.ref === `refs/heads/${repository.default_branch}`) {
      const paths = new Set<string>();
      for (const commit of (payload.commits ?? []) as Array<{ added?: string[]; modified?: string[]; removed?: string[] }>) {
        for (const p of [...(commit.added ?? []), ...(commit.modified ?? []), ...(commit.removed ?? [])]) paths.add(p);
      }
      task = { type: "push", paths: [...paths] };
    }
  } else if (event === "pull_request") {
    if (payload.action === "closed") task = { type: "pull_closed", number: payload.pull_request.number, merged: payload.pull_request.merged === true };
  } else if (event === "deployment_status") {
    if (payload.deployment_status?.state === "success") {
      task = {
        type: "deployment",
        event: {
          sha: payload.deployment.sha,
          ref: payload.deployment.ref,
          environment: payload.deployment_status.environment ?? payload.deployment.environment ?? "",
          url: payload.deployment_status.environment_url || payload.deployment_status.target_url || null,
        },
      };
    }
  }
  if (task) await agent.enqueue(task);
  return json({ ok: true, event, queued: task?.type ?? null });
}

// ---- Claude Managed Agents --------------------------------------------------

export async function anthropicWebhook(request: Request, env: AppEnv): Promise<Response> {
  const body = await request.text();
  if (!env.ANTHROPIC_WEBHOOK_SIGNING_KEY || !env.ANTHROPIC_API_KEY) return json({ error: "not configured" }, 503);
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  let event;
  try {
    // Standard Webhooks: verifies webhook-id / webhook-timestamp / webhook-signature over the raw body.
    event = client.beta.webhooks.unwrap(body, {
      headers: Object.fromEntries(request.headers),
      key: env.ANTHROPIC_WEBHOOK_SIGNING_KEY,
    });
  } catch {
    return json({ error: "bad signature" }, 401);
  }
  if (event.data.type !== "session.status_idled" && event.data.type !== "session.status_terminated") {
    return json({ ok: true, ignored: event.data.type });
  }
  // The payload is thin: fetch the session to learn which repo it belongs to.
  const sessionId = event.data.session_id ?? event.data.id;
  const session = await client.beta.sessions.retrieve(sessionId);
  const metadata = (session.metadata ?? {}) as Record<string, string>;
  if (metadata.app !== "standards-loop" || !metadata.repo?.includes("/")) return json({ ok: true, ignored: "not a standards-loop session" });
  const [owner, repo] = metadata.repo.split("/") as [string, string];
  // Retries carry the same event id; the engine ignores sessions it has already settled.
  await (await agentFor(env, owner, repo)).enqueue({ type: "session", sessionId });
  return json({ ok: true, queued: "session" });
}

// ---- admin ------------------------------------------------------------------

async function admin(request: Request, env: AppEnv, url: URL): Promise<Response> {
  const auth = request.headers.get("authorization") ?? "";
  if (!env.ADMIN_TOKEN || !timingSafeEqual(auth, `Bearer ${env.ADMIN_TOKEN}`)) return json({ error: "not found" }, 404);
  // /admin/:owner/:repo/status | /admin/:owner/:repo/run/:id | /admin/:owner/:repo/sync
  const [, , owner, repo, action, id] = url.pathname.split("/");
  if (!owner || !repo) return json({ error: "not found" }, 404);
  const agent = await agentFor(env, owner, repo);
  if (!(await agent.isInitialised())) return json({ error: "repo not installed" }, 404);
  if (request.method === "GET" && action === "status") return json(await agent.getStatus());
  if (request.method === "POST" && action === "run" && id) {
    await agent.enqueue({ type: "run", id, trigger: "manual" });
    return json({ ok: true, queued: id });
  }
  if (request.method === "POST" && action === "sync") {
    await agent.enqueue({ type: "bootstrap" });
    return json({ ok: true, queued: "bootstrap" });
  }
  return json({ error: "not found" }, 404);
}

// ---- service-binding RPC for the sandbox Worker --------------------------------

export class Internal extends WorkerEntrypoint<AppEnv> {
  /** `measure_page` / `run_axe` for the agent, using the same code as the scheduled checks. */
  async runTool(name: string, input: unknown): Promise<string> {
    const measurer = createCloudflareMeasurer(this.env.BROWSER, axeSource);
    try {
      return JSON.stringify(await runCustomTool(measurer, name, input));
    } finally {
      await measurer.close?.().catch(() => {});
    }
  }

  /**
   * GitHub token for git traffic to one repository. Returns null unless the
   * app is installed there and a fix session is running for it right now.
   */
  async mintRepoToken(owner: string, repo: string): Promise<string | null> {
    if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return null;
    const agent = await agentFor(this.env, owner, repo);
    return agent.mintFixToken();
  }
}
