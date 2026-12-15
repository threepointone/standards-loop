import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import type { AppEnv } from "../../src/env";
import { base64url, createAppJwt, importPrivateKey } from "../../src/github/app";
import { signGitHubPayload } from "../../src/github/webhook";
import { emptyLoop, SqlStore, type SqlTag } from "../../src/loop/store";
import type { RepoAgent } from "../../src/repo-agent";

const appEnv = env as unknown as AppEnv;
const worker = (exports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;

function post(path: string, body: string, headers: Record<string, string>) {
  return worker.fetch(new Request(`https://standards-loop.test${path}`, { method: "POST", body, headers }));
}

describe("Durable Object SQL store", () => {
  it("persists loops, measurements and meta in the agent's SQLite", async () => {
    const stub = await getAgentByName<AppEnv, RepoAgent>(appEnv.RepoAgent, "acme/store-test");
    await runInDurableObject(stub, async (instance) => {
      const store = new SqlStore(((strings: TemplateStringsArray, ...values: (string | number | boolean | null)[]) => instance.sql(strings, ...values)) as SqlTag);
      expect(store.getMeta("compiled")).toBeNull();
      store.setMeta("repo", { owner: "acme", repo: "site", installationId: 7 });
      store.setMeta("repo", { owner: "acme", repo: "site", installationId: 8 });
      expect(store.getMeta("repo")).toEqual({ owner: "acme", repo: "site", installationId: 8 });

      expect(store.getLoop("fast")).toEqual(emptyLoop("fast"));
      store.putLoop({ ...emptyLoop("fast"), status: "failing", issueNumber: 3, sessionId: "sesn_1", attempts: 1 });
      store.putLoop({ ...emptyLoop("deps"), status: "failing", prNumber: 9 });
      expect(store.findLoopBySession("sesn_1")).toMatchObject({ standardId: "fast", issueNumber: 3 });
      expect(store.findLoopByPull(9)).toMatchObject({ standardId: "deps" });
      expect(store.findLoopBySession("sesn_nope")).toBeNull();
      store.putLoop({ ...store.getLoop("fast"), sessionId: null, prNumber: 4 });
      expect(store.findLoopBySession("sesn_1")).toBeNull();
      expect(store.listLoops().map((l) => l.standardId)).toEqual(["deps", "fast"]);

      for (let i = 0; i < 3; i++) store.addMeasurement({ standardId: "fast", at: 1000 + i, ok: i === 2, trigger: "schedule", summary: `run ${i}`, data: { i } });
      expect(store.recentMeasurements("fast", 2)).toEqual([
        { standardId: "fast", at: 1002, ok: true, trigger: "schedule", summary: "run 2", data: { i: 2 } },
        { standardId: "fast", at: 1001, ok: false, trigger: "schedule", summary: "run 1", data: { i: 1 } },
      ]);
    });
  });

  it("reports uninitialised repos and refuses to mint tokens for them", async () => {
    const stub = await getAgentByName<AppEnv, RepoAgent>(appEnv.RepoAgent, "acme/never-installed");
    expect(await stub.isInitialised()).toBe(false);
    expect(await stub.mintFixToken()).toBeNull();
  });
});

describe("WebCrypto in workerd", () => {
  it("imports an RSA key and signs a verifiable RS256 JWT", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
    const b64 = btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n");
    const pem = `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----\n`;

    const jwt = await createAppJwt("4242", await importPrivateKey(pem));
    const [header, payload, signature] = jwt.split(".") as [string, string, string];
    const sig = Uint8Array.from(atob(signature.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, sig, new TextEncoder().encode(`${header}.${payload}`))).toBe(true);
    expect(JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))).iss).toBe("4242");
  });
});

describe("POST /webhooks/github", () => {
  const body = JSON.stringify({ zen: "Keep it logically awesome.", hook_id: 1 });

  it("rejects unsigned and wrongly signed deliveries", async () => {
    expect((await post("/webhooks/github", body, { "x-github-event": "ping" })).status).toBe(401);
    const wrong = await signGitHubPayload("not-the-secret", body);
    expect((await post("/webhooks/github", body, { "x-github-event": "ping", "x-hub-signature-256": wrong })).status).toBe(401);
  });

  it("accepts a correctly signed delivery", async () => {
    const signature = await signGitHubPayload("test-github-secret", body);
    const response = await post("/webhooks/github", body, { "x-github-event": "ping", "x-hub-signature-256": signature });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ignored: "ping" });
  });
});

describe("POST /webhooks/anthropic", () => {
  // Standard Webhooks: base64(HMAC-SHA256(secret, `${id}.${timestamp}.${body}`)), secret = base64 after "whsec_".
  const SECRET = "whsec_dGVzdC1zaWduaW5nLWtleS1ub3QtcmVhbC0wMTIzNDU2Nzg5";
  async function sign(id: string, timestamp: number, payload: string, secret = SECRET) {
    const keyBytes = Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${payload}`));
    return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
  }
  const event = (type: string) =>
    JSON.stringify({ type: "event", id: "whe_test1", created_at: new Date().toISOString(), data: { type, id: "sesn_01TEST", session_id: "sesn_01TEST", organization_id: "org", workspace_id: "wrkspc" } });
  const now = () => Math.floor(Date.now() / 1000);

  it("verifies the Standard Webhooks signature", async () => {
    const payload = event("session.status_run_started");
    const ts = now();
    const response = await post("/webhooks/anthropic", payload, { "webhook-id": "whe_test1", "webhook-timestamp": String(ts), "webhook-signature": await sign("whe_test1", ts, payload) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ignored: "session.status_run_started" });
  });

  it("rejects a bad signature, a tampered body, a stale timestamp and missing headers", async () => {
    const payload = event("session.status_idled");
    const ts = now();
    const good = await sign("whe_test1", ts, payload);
    const headers = { "webhook-id": "whe_test1", "webhook-timestamp": String(ts), "webhook-signature": good };
    expect((await post("/webhooks/anthropic", payload, { ...headers, "webhook-signature": await sign("whe_test1", ts, payload, "whsec_b3RoZXItc2VjcmV0LW90aGVyLXNlY3JldC0wMTIzNDU2Nzg5") })).status).toBe(401);
    expect((await post("/webhooks/anthropic", payload.replace("sesn_01TEST", "sesn_01EVIL"), headers)).status).toBe(401);
    const old = ts - 3600;
    expect((await post("/webhooks/anthropic", payload, { "webhook-id": "whe_test1", "webhook-timestamp": String(old), "webhook-signature": await sign("whe_test1", old, payload) })).status).toBe(401);
    expect((await post("/webhooks/anthropic", payload, {})).status).toBe(401);
  });
});

describe("other routes", () => {
  it("serves a liveness check and hides admin routes without a token", async () => {
    const live = await worker.fetch(new Request("https://standards-loop.test/"));
    expect(await live.json()).toEqual({ name: "standards-loop", ok: true });
    expect((await worker.fetch(new Request("https://standards-loop.test/admin/acme/site/status"))).status).toBe(404);
    expect((await worker.fetch(new Request("https://standards-loop.test/nope"))).status).toBe(404);
  });

  it("base64url has no padding or URL-unsafe characters", () => {
    expect(base64url(new Uint8Array([251, 255, 254]))).toBe("-__-");
    expect(base64url("a")).toBe("YQ");
  });
});
