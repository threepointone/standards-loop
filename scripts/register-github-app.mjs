#!/usr/bin/env node
// Register the GitHub App from app.json using GitHub's manifest flow, and put
// its credentials straight into Worker secrets. Nothing secret is printed or
// written to disk.
//
//   npm run register-app -- --url https://standards-loop.<subdomain>.workers.dev
//   npm run register-app -- --url ... --org my-org      # register under an organisation
//   npm run register-app -- --url ... --dry-run         # print the manifest and exit
//
// What happens: a page opens in your browser with one button. GitHub shows the
// app's name and permissions for you to confirm, then redirects back to this
// script on 127.0.0.1, which exchanges the one-time code for the app id,
// webhook secret and private key and pipes each into `wrangler secret put`.

import { spawnSync } from "node:child_process";
import { createPrivateKey, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = 8976;
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
};

export function buildManifest(workerUrl, name) {
  const manifest = JSON.parse(readFileSync(join(root, "app.json"), "utf8"));
  const base = new URL(workerUrl);
  if (base.protocol !== "https:") throw new Error("--url must be the https URL of the deployed Worker");
  manifest.hook_attributes.url = new URL("/webhooks/github", base).toString();
  manifest.redirect_url = `http://127.0.0.1:${PORT}/callback`;
  if (name) manifest.name = name;
  return manifest;
}

/** GitHub issues PKCS#1 keys; store PKCS#8 so WebCrypto can import it directly. */
export function toPkcs8(pem) {
  return createPrivateKey(pem).export({ type: "pkcs8", format: "pem" });
}

function putSecret(name, value) {
  const result = spawnSync("npx", ["wrangler", "secret", "put", name], { cwd: root, input: String(value), stdio: ["pipe", "inherit", "inherit"] });
  if (result.status !== 0) throw new Error(`wrangler secret put ${name} failed`);
}

async function main() {
  const workerUrl = arg("url");
  if (!workerUrl) throw new Error("usage: npm run register-app -- --url https://standards-loop.<subdomain>.workers.dev [--org <org>] [--name <app name>]");
  const manifest = buildManifest(workerUrl, arg("name"));
  if (process.argv.includes("--dry-run")) return console.log(JSON.stringify(manifest, null, 2));

  const org = arg("org");
  const state = randomBytes(16).toString("hex");
  const action = org ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${state}` : `https://github.com/settings/apps/new?state=${state}`;
  const escape = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    try {
      if (url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(`<!doctype html><meta charset="utf-8"><title>Register standards-loop</title>
<body style="font:16px system-ui;max-width:36rem;margin:4rem auto">
<h1>Register the standards-loop GitHub App</h1>
<p>Webhook URL: <code>${escape(manifest.hook_attributes.url)}</code></p>
<form action="${escape(action)}" method="post">
<input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest))}">
<button type="submit" style="font:inherit;padding:.6rem 1rem">Create GitHub App</button>
</form></body>`);
      }
      if (url.pathname === "/callback") {
        if (url.searchParams.get("state") !== state) throw new Error("state mismatch");
        const code = url.searchParams.get("code");
        const response = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
          method: "POST",
          headers: { accept: "application/vnd.github+json", "user-agent": "standards-loop-setup" },
        });
        if (!response.ok) throw new Error(`GitHub rejected the code: ${response.status}`);
        const app = await response.json();
        putSecret("GITHUB_APP_ID", app.id);
        putSecret("GITHUB_WEBHOOK_SECRET", app.webhook_secret);
        putSecret("GITHUB_APP_PRIVATE_KEY", toPkcs8(app.pem));
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<body style="font:16px system-ui;max-width:36rem;margin:4rem auto"><h1>Done</h1><p>App <b>${escape(app.slug)}</b> registered and its secrets are set on the Worker.</p><p><a href="${escape(app.html_url)}/installations/new">Install it on a repository</a></p></body>`);
        console.log(`\nRegistered GitHub App "${app.slug}" (id ${app.id}). Secrets set: GITHUB_APP_ID, GITHUB_WEBHOOK_SECRET, GITHUB_APP_PRIVATE_KEY.`);
        console.log(`Install it: ${app.html_url}/installations/new`);
        server.close();
        return;
      }
      res.writeHead(404).end();
    } catch (error) {
      res.writeHead(500, { "content-type": "text/plain" }).end(String(error.message));
      console.error(error.message);
      server.close();
      process.exitCode = 1;
    }
  });
  server.listen(PORT, "127.0.0.1", () => {
    const local = `http://127.0.0.1:${PORT}/`;
    console.log(`Open ${local} and click "Create GitHub App".`);
    spawnSync(process.platform === "darwin" ? "open" : "xdg-open", [local], { stdio: "ignore" });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
