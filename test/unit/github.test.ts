import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createAppJwt, GitHubApp, importPrivateKey, pkcs1ToPkcs8 } from "../../src/github/app";
import { RestGitHub } from "../../src/github/client";
import { signGitHubPayload, verifyGitHubSignature } from "../../src/github/webhook";

// A throwaway key generated for this test run. Never a real App key.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS1_PEM = privateKey.export({ type: "pkcs1", format: "pem" }) as string; // what GitHub hands out
const PKCS8_PEM = privateKey.export({ type: "pkcs8", format: "pem" }) as string;

function decode(part: string) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

function verifyJwt(jwt: string): boolean {
  const [header, payload, signature] = jwt.split(".") as [string, string, string];
  return createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature, "base64url"));
}

describe("GitHub App JWT", () => {
  it("wraps PKCS#1 into the same PKCS#8 bytes Node produces", () => {
    const pkcs1 = privateKey.export({ type: "pkcs1", format: "der" });
    const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
    expect(Buffer.from(pkcs1ToPkcs8(new Uint8Array(pkcs1))).equals(pkcs8)).toBe(true);
  });

  for (const [name, pem] of [["PKCS#1 (as downloaded from GitHub)", PKCS1_PEM], ["PKCS#8", PKCS8_PEM], ["PKCS#1 with escaped newlines", PKCS1_PEM.replace(/\n/g, "\\n")]] as const) {
    it(`signs an RS256 JWT from a ${name} key`, async () => {
      const now = Date.UTC(2026, 0, 1);
      const jwt = await createAppJwt("12345", await importPrivateKey(pem), now);
      const [header, payload] = jwt.split(".") as [string, string];
      expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
      expect(decode(payload)).toEqual({ iat: now / 1000 - 60, exp: now / 1000 - 60 + 540, iss: "12345" });
      expect(verifyJwt(jwt)).toBe(true);
    });
  }

  it("rejects things that are not private keys", async () => {
    await expect(importPrivateKey("not a key")).rejects.toThrow(/not a PEM private key/);
  });

  it("exchanges the JWT for an installation token and caches it", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init! });
      return Response.json({ token: `ghs_fake_${calls.length}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 });
    }) as typeof fetch;
    const app = new GitHubApp("12345", PKCS1_PEM, fetcher);

    expect(await app.installationToken(99)).toBe("ghs_fake_1");
    expect(await app.installationToken(99)).toBe("ghs_fake_1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.github.com/app/installations/99/access_tokens");
    expect(calls[0]!.init.method).toBe("POST");
    const auth = (calls[0]!.init.headers as Record<string, string>).authorization!;
    expect(auth.startsWith("Bearer ")).toBe(true);
    expect(verifyJwt(auth.slice(7))).toBe(true);

    // A scoped token is a separate request with the scope in the body.
    expect(await app.installationToken(99, { repositories: ["demo"], permissions: { contents: "write" } })).toBe("ghs_fake_2");
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ repositories: ["demo"], permissions: { contents: "write" } });
  });
});

describe("GitHub webhook signatures", () => {
  const secret = "test-secret";
  const body = JSON.stringify({ action: "opened", number: 1 });

  it("accepts a valid X-Hub-Signature-256", async () => {
    // Known-answer check against Node's HMAC.
    const { createHmac } = await import("node:crypto");
    const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    expect(await signGitHubPayload(secret, body)).toBe(expected);
    expect(await verifyGitHubSignature(secret, body, expected)).toBe(true);
  });

  it("rejects a tampered body, a wrong secret, and missing or malformed headers", async () => {
    const good = await signGitHubPayload(secret, body);
    expect(await verifyGitHubSignature(secret, `${body} `, good)).toBe(false);
    expect(await verifyGitHubSignature("other", body, good)).toBe(false);
    expect(await verifyGitHubSignature(secret, body, null)).toBe(false);
    expect(await verifyGitHubSignature(secret, body, good.replace("sha256=", "sha1="))).toBe(false);
    expect(await verifyGitHubSignature("", body, good)).toBe(false);
  });
});

describe("RestGitHub", () => {
  it("sends the request shapes GitHub's REST API expects", async () => {
    const calls: Array<{ method: string; url: string; body: any; auth: string }> = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init!.method!, url, body: init!.body ? JSON.parse(String(init!.body)) : undefined, auth: (init!.headers as Record<string, string>).authorization! });
      if (url.endsWith("/contents/STANDARDS.md")) return Response.json({ encoding: "base64", content: Buffer.from("# Stándards\n").toString("base64"), sha: "abc" });
      if (url.includes("/contents/missing")) return new Response("{}", { status: 404 });
      if (url.includes("/git/ref/heads/")) return new Response("{}", { status: 404 });
      if (url.endsWith("/pulls") && init!.method === "POST") return Response.json({ number: 7, state: "open", merged: false, html_url: "u", head: { ref: "b", sha: "s" } }, { status: 201 });
      if (url.includes("/compare/")) return Response.json({ ahead_by: 2 });
      return Response.json({}, { status: 201 });
    }) as typeof fetch;
    const gh = new RestGitHub({ owner: "o", repo: "r" }, async () => "ghs_fake", fetcher);

    expect(await gh.getFile("STANDARDS.md")).toEqual({ content: "# Stándards\n", sha: "abc" });
    expect(await gh.getFile("missing.json")).toBeNull();
    expect(await gh.getBranchSha("standards/x")).toBeNull();
    expect(await gh.aheadBy("main", "standards/x")).toBe(2);
    await gh.putFile({ path: ".standards/compiled.json", content: "{}\n", message: "m", branch: "b" });
    await gh.createPull({ title: "t", body: "b", head: "standards/x", base: "main" });
    await gh.createCheckRun({ name: "standards: A", headSha: "s", conclusion: "failure", title: "t", summary: "s" });

    expect(calls.every((c) => c.auth === "Bearer ghs_fake")).toBe(true);
    expect(calls.find((c) => c.method === "PUT")).toMatchObject({
      url: "https://api.github.com/repos/o/r/contents/.standards/compiled.json",
      body: { message: "m", content: Buffer.from("{}\n").toString("base64"), branch: "b" },
    });
    expect(calls.find((c) => c.url.endsWith("/pulls"))!.body).toEqual({ title: "t", body: "b", head: "standards/x", base: "main" });
    expect(calls.find((c) => c.url.endsWith("/check-runs"))!.body).toMatchObject({ name: "standards: A", head_sha: "s", status: "completed", conclusion: "failure", output: { title: "t", summary: "s" } });
    expect(calls.find((c) => c.url.includes("/compare/"))!.url).toBe("https://api.github.com/repos/o/r/compare/main...standards%2Fx");
  });
});
