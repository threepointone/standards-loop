// The whole Worker in workerd: a signed GitHub webhook arrives, the repo's
// Durable Object loads the compiled standards with an installation token
// minted from a (throwaway) App key, schedules the checks, runs one from an
// alarm and opens an issue. GitHub and OSV are faked at the network edge.

import { runDurableObjectAlarm } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import type { AppEnv } from "../../src/env";
import { signGitHubPayload } from "../../src/github/webhook";
import type { RepoAgent } from "../../src/repo-agent";

const appEnv = env as unknown as AppEnv;
const worker = (exports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;

type Logged = { method: string; url: string; auth: string | null; body: any };
const outboundLog = async () => (await (await fetch("https://fake.test/__log")).json()) as Logged[];

async function deliver(event: string, payload: object) {
  const body = JSON.stringify(payload);
  return worker.fetch(
    new Request("https://standards-loop.test/webhooks/github", {
      method: "POST",
      body,
      headers: { "x-github-event": event, "x-hub-signature-256": await signGitHubPayload("test-github-secret", body) },
    }),
  );
}

/** Fire the object's alarms until `done` holds (schedules are 1-35 s out, so wait for them to come due). */
async function drain(stub: DurableObjectStub<RepoAgent>, done: () => Promise<boolean>, timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await runDurableObjectAlarm(stub);
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("timed out waiting for the Durable Object");
}

describe("install -> sync -> scheduled check -> issue", () => {
  it("runs the loop end to end inside the Workers runtime", async () => {
    await fetch("https://fake.test/__reset");
    const response = await deliver("installation", { action: "created", installation: { id: 7 }, repositories: [{ full_name: "acme/site" }] });
    expect(await response.json()).toEqual({ ok: true, added: 1, removed: 0 });

    const stub = await getAgentByName<AppEnv, RepoAgent>(appEnv.RepoAgent, "acme/site");
    expect(await stub.isInitialised()).toBe(true);

    // 1. bootstrap: compiled.json is loaded and the check is scheduled.
    await drain(stub, async () => (await stub.getStatus()).standards.length === 1);
    const status = await stub.getStatus();
    expect(status).toMatchObject({ repo: "acme/site", compileError: null, standards: [{ id: "dependencies-stay-patched", kind: "cve" }] });

    // 2. the first run finds the lodash advisory and opens the issue.
    await drain(stub, async () => (await outboundLog()).some((r) => r.url.endsWith("/repos/acme/site/issues")));
    const log = await outboundLog();
    const issue = log.find((r) => r.url.endsWith("/repos/acme/site/issues"))!;
    expect(issue.method).toBe("POST");
    expect(issue.body.title).toBe("Standard failing: Dependencies stay patched");
    expect(issue.body.body).toContain("GHSA-35jh-r3h4-6jhm");
    expect(issue.body.body).toContain("| lodash | 4.17.15 |");

    // The installation token came from a JWT signed with the PKCS#1 key, and was reused.
    expect(log.filter((r) => r.url.endsWith("/access_tokens"))).toHaveLength(1);
    expect(log.find((r) => r.url.includes("api.osv.dev/v1/querybatch"))!.body).toEqual({ queries: [{ package: { name: "lodash", ecosystem: "npm" }, version: "4.17.15" }] });

    const after = await stub.getStatus();
    expect(after.standards[0]!.loop).toMatchObject({ status: "failing", issueNumber: 1, sessionId: null });
    // No fix session is running, so the sandbox cannot get a token for this repo.
    expect(await stub.mintFixToken()).toBeNull();
  });

  it("queues work for pushes to the default branch only", async () => {
    const repository = { name: "site", full_name: "acme/site", default_branch: "main" };
    const main = await deliver("push", { ref: "refs/heads/main", installation: { id: 7 }, repository, commits: [{ modified: ["STANDARDS.md"], added: [], removed: [] }] });
    expect(await main.json()).toEqual({ ok: true, event: "push", queued: "push" });
    const branch = await deliver("push", { ref: "refs/heads/feature", installation: { id: 7 }, repository, commits: [] });
    expect(await branch.json()).toEqual({ ok: true, event: "push", queued: null });
    const closed = await deliver("pull_request", { action: "closed", installation: { id: 7 }, repository, pull_request: { number: 5, merged: true } });
    expect(await closed.json()).toEqual({ ok: true, event: "pull_request", queued: "pull_closed" });
    const deployed = await deliver("deployment_status", { installation: { id: 7 }, repository, deployment: { sha: "abc", ref: "main", environment: "production" }, deployment_status: { state: "success", environment_url: "https://demo.test" } });
    expect(await deployed.json()).toEqual({ ok: true, event: "deployment_status", queued: "deployment" });
    const pending = await deliver("deployment_status", { installation: { id: 7 }, repository, deployment: { sha: "abc", ref: "main" }, deployment_status: { state: "in_progress" } });
    expect(await pending.json()).toEqual({ ok: true, event: "deployment_status", queued: null });
  });
});
