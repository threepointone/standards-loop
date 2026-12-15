// Runs in Node (from vitest.config.ts) as miniflare's outbound service: a tiny
// GitHub + OSV for the Workers-runtime tests. Tests read back what was sent
// through https://fake.test/__log.

import { parseStandards, serializeCompiled } from "../../src/standards/parse.ts";

const STANDARDS = `# Standards
## Dependencies stay patched
Watch OSV for advisories on our dependencies.
- feed: osv
- severity: high and up
- every: 6h
- on-fail: issue
`;
const FILES: Record<string, string> = {
  "STANDARDS.md": STANDARDS,
  ".standards/compiled.json": serializeCompiled(parseStandards(STANDARDS)),
  "package.json": JSON.stringify({ dependencies: { lodash: "4.17.15" } }),
  "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/lodash": { version: "4.17.15" } } }),
};

const log: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];

export async function fakeOutbound(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname === "fake.test") {
    if (url.pathname === "/__reset") log.length = 0;
    return Response.json(log);
  }
  const text = await request.text();
  const auth = request.headers.get("authorization");
  log.push({ method: request.method, url: request.url, auth: auth ? auth.replace(/ .*/, " …") : null, body: text ? JSON.parse(text) : null });

  if (url.hostname === "api.osv.dev") {
    if (url.pathname === "/v1/querybatch") return Response.json({ results: [{ vulns: [{ id: "GHSA-35jh-r3h4-6jhm" }] }] });
    return Response.json({
      id: "GHSA-35jh-r3h4-6jhm",
      summary: "Command Injection in lodash",
      database_specific: { severity: "HIGH" },
      affected: [{ package: { name: "lodash", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }] }],
    });
  }
  if (url.hostname !== "api.github.com") return new Response("unexpected outbound request", { status: 599 });

  const path = url.pathname;
  if (path === "/app/installations/7/access_tokens") {
    // A real App JWT has three base64url parts.
    if (!/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(auth ?? "")) return new Response("bad jwt", { status: 401 });
    return Response.json({ token: "ghs_fake_installation", expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 });
  }
  if (auth !== "Bearer ghs_fake_installation") return new Response("bad token", { status: 401 });
  if (path === "/repos/acme/site") return Response.json({ default_branch: "main" });
  const file = /^\/repos\/acme\/site\/contents\/(.+)$/.exec(path);
  if (file && request.method === "GET") {
    const content = FILES[decodeURIComponent(file[1]!)];
    return content === undefined ? new Response("{}", { status: 404 }) : Response.json({ encoding: "base64", content: Buffer.from(content).toString("base64"), sha: "blobsha" });
  }
  if (path === "/repos/acme/site/issues" && request.method === "POST") return Response.json({ number: 1, state: "open", html_url: "https://github.com/acme/site/issues/1" }, { status: 201 });
  return new Response(`no fake for ${request.method} ${path}`, { status: 404 });
}
