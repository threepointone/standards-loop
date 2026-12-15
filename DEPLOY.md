# Deploying standards-loop

Two stages. Stage 1 gets the whole loop running with an Anthropic-hosted sandbox
(`FIX_MODE=cloud`), which needs the fewest moving parts. Stage 2 moves the sandbox onto
your Cloudflare account (`FIX_MODE=self_hosted`), which is the intended design.

Nothing here has been run against real accounts yet: v0 was built without Cloudflare,
Anthropic or GitHub App credentials. Expect to find rough edges in the steps marked
*unverified*, and see [the checklist](#first-run-checklist) at the end.

- **Part 1** is what only you can do: sign in, click, and type secrets. Every secret
  goes straight from the page that shows it into `wrangler secret put`, which prompts
  for the value. None of them should be pasted into a chat.
- **Part 2** is commands an assistant can run for you on your Mac once Part 1's
  sign-ins exist.

The parts interleave. This is the order:

| # | Who | What | Where |
|---|---|---|---|
| 1 | you | Sign in to Cloudflare with wrangler | [1.1](#11-cloudflare-sign-in) |
| 2 | assistant | Install, test, deploy the app Worker; note its URL | [2.1](#21-deploy-the-app-worker) |
| 3 | you | Register the GitHub App (one click; secrets set for you) | [1.2](#12-github-app) |
| 4 | you | Anthropic API key | [1.3](#13-anthropic-api-key) |
| 5 | assistant | Create the fix agent and the hosted environment | [2.2](#22-create-the-agent-and-environment) |
| 6 | you | Managed Agents webhook and its signing secret | [1.4](#14-managed-agents-webhook) |
| 7 | you | Demo repo: Cloudflare API token as a repo secret | [1.5](#15-demo-repo-deploy-token) |
| 8 | assistant | Demo repo: set the site URL, merge, deploy | [2.3](#23-demo-repo) |
| 9 | you | Install the GitHub App on the demo repo | [1.6](#16-install-the-app) |
| 10 | assistant | Watch the first loop | [2.4](#24-watch-the-first-loop) |
| 11 | you + assistant | Stage 2: self-hosted sandbox | [1.7](#17-stage-2-self-hosted-sandbox), [2.5](#25-stage-2-sandbox-worker) |

## Secrets at a glance

App Worker (`standards-loop`):

| Secret | What it is | Set by |
|---|---|---|
| `GITHUB_APP_ID` | The App's numeric id | `npm run register-app` (1.2) |
| `GITHUB_APP_PRIVATE_KEY` | The App's private key (PEM) | `npm run register-app` (1.2) |
| `GITHUB_WEBHOOK_SECRET` | Signs GitHub's webhook deliveries | `npm run register-app` (1.2) |
| `ANTHROPIC_API_KEY` | Compile step and Managed Agents sessions | you (1.3) |
| `ANTHROPIC_WEBHOOK_SIGNING_KEY` | `whsec_...`, signs Managed Agents webhooks to this Worker | you (1.4) |
| `FIX_AGENT_ID` | `agent_...`, not sensitive | `npm run provision` (2.2) |
| `FIX_ENVIRONMENT_ID` | `env_...`, not sensitive | `npm run provision` (2.2), or you for self-hosted (1.7) |
| `ADMIN_TOKEN` | Optional. Enables `/admin/...` for manual runs and status | you, any long random string |

Sandbox Worker (stage 2 only, the Cloudflare template):

| Secret | What it is |
|---|---|
| `ENVIRONMENT_ID` | The self-hosted environment's id (same value as `FIX_ENVIRONMENT_ID`) |
| `ANTHROPIC_ENVIRONMENT_KEY` | `sk-ant-oat01-...`, issued with the self-hosted environment |
| `ANTHROPIC_API_KEY` | An Anthropic API key (can be the same one) |
| `WEBHOOK_SECRET` | `whsec_...` for the *second* webhook endpoint, the one pointing at the sandbox Worker |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | R2 API token for workspace snapshots |
| `BACKUP_BUCKET_NAME` | `claude-managed-agents-snapshots` |
| `CLOUDFLARE_ACCOUNT_ID` | Your account id |

Demo repo (`standards-loop-demo`), as a GitHub Actions secret: `CLOUDFLARE_API_TOKEN`.

---

## Part 1: only you

### 1.1 Cloudflare sign-in

```sh
cd standards-loop
npx wrangler login
```

A browser tab opens; approve it. Browser Rendering and Durable Objects are on by
default; no dashboard setup is needed for stage 1. Stage 2 needs the Workers Paid plan
(Containers).

### 1.2 GitHub App

After the app Worker is deployed (2.1) and you have its URL:

```sh
npm run register-app -- --url https://standards-loop.<your-subdomain>.workers.dev
```

A local page opens with one button, **Create GitHub App**. GitHub shows the name and
permissions from [`app.json`](./app.json); confirm. GitHub redirects back to the script
on `127.0.0.1`, which exchanges the one-time code for the App's id, webhook secret and
private key and pipes each into `wrangler secret put`. Nothing is printed or saved to
disk. The key GitHub issues is PKCS#1; the script stores it as PKCS#8, and the Worker
accepts either.

Add `--org <name>` to register under an organisation, `--name <name>` if
"standards-loop" is taken, `--dry-run` to print the manifest and stop.

Permissions requested: contents write, pull requests write, issues write, checks write,
metadata read, deployments read. Events: push, pull_request, deployment_status.
(`installation` and `installation_repositories` are delivered to every App automatically
and cannot be listed in a manifest.)

<details>
<summary>By hand, if the script does not work for you</summary>

github.com → Settings → Developer settings → GitHub Apps → New GitHub App. Webhook URL
`https://standards-loop.<your-subdomain>.workers.dev/webhooks/github`; generate a
webhook secret and enter it; set the permissions and events above; "Only on this
account". Create, then "Generate a private key" (downloads a `.pem`). Then:

```sh
npx wrangler secret put GITHUB_APP_ID            # the "App ID" shown on the App's page
npx wrangler secret put GITHUB_WEBHOOK_SECRET    # the secret you entered
npx wrangler secret put GITHUB_APP_PRIVATE_KEY < ~/Downloads/<app-name>.<date>.private-key.pem
rm ~/Downloads/<app-name>.<date>.private-key.pem
```
</details>

### 1.3 Anthropic API key

[platform.claude.com](https://platform.claude.com) → Settings → API keys → Create key.

```sh
npx wrangler secret put ANTHROPIC_API_KEY
```

For step 2.2 your shell also needs Anthropic credentials. Either run `ant auth login`
(browser sign-in with a Console account, no key to handle; install the `ant` CLI
first), or `export ANTHROPIC_API_KEY=...` in the terminal you run 2.2 from.

### 1.4 Managed Agents webhook

Console → Manage → Webhooks (for the default workspace:
`https://platform.claude.com/settings/workspaces/default/webhooks`) → add an endpoint.

- URL: `https://standards-loop.<your-subdomain>.workers.dev/webhooks/anthropic`
- Events: `session.status_idled` and `session.status_terminated`

The signing secret (`whsec_...`) is shown once:

```sh
npx wrangler secret put ANTHROPIC_WEBHOOK_SIGNING_KEY
```

### 1.5 Demo repo deploy token

dash.cloudflare.com → My Profile → API Tokens → Create Token → the "Edit Cloudflare
Workers" template → create. Then in `threepointone/standards-loop-demo`: Settings →
Secrets and variables → Actions → New repository secret, name `CLOUDFLARE_API_TOKEN`.
If your Cloudflare login has more than one account, also add a repository *variable*
`CLOUDFLARE_ACCOUNT_ID`.

### 1.6 Install the App

Open the link the register script printed
(`https://github.com/apps/<app-slug>/installations/new`), choose "Only select
repositories", pick `standards-loop-demo`, install.

Within a minute the app opens a pull request on the demo repo, **Compile
STANDARDS.md**, with a table of how it read each standard. Merge it. The three checks
run shortly after (staggered about 30 seconds apart).

### 1.7 Stage 2: self-hosted sandbox

Do this after stage 1 works end to end.

1. **Environment.** Console → Environments
   (`https://platform.claude.com/workspaces/default/environments`) → create a
   *self-hosted* environment. Copy its id (`env_...`) and generate its environment key
   (`sk-ant-oat01-...`, shown once).
2. **R2 token.** dash.cloudflare.com → R2 → Manage R2 API Tokens → Create token, read
   and write on the bucket `claude-managed-agents-snapshots` (the first sandbox deploy
   creates the bucket; create the token after 2.5 step 2 if it does not exist yet).
3. **Second webhook endpoint.** Console → Webhooks → add another endpoint:
   - URL: `https://claude-managed-agents-control-plane.<your-subdomain>.workers.dev/webhooks`
   - Events: `session.status_run_started`, `session.status_idled`, `session.status_terminated`
4. **Secrets**, from `standards-loop/sandbox/upstream` after 2.5 step 1:

   ```sh
   npx wrangler secret put ENVIRONMENT_ID
   npx wrangler secret put ANTHROPIC_ENVIRONMENT_KEY
   npx wrangler secret put ANTHROPIC_API_KEY
   npx wrangler secret put WEBHOOK_SECRET            # from the second endpoint
   npx wrangler secret put R2_ACCESS_KEY_ID
   npx wrangler secret put R2_SECRET_ACCESS_KEY
   npx wrangler secret put BACKUP_BUCKET_NAME        # claude-managed-agents-snapshots
   npx wrangler secret put CLOUDFLARE_ACCOUNT_ID
   ```

   And on the app Worker, from `standards-loop`:

   ```sh
   npx wrangler secret put FIX_ENVIRONMENT_ID        # the self-hosted env_... id
   ```
5. **Lock the sandbox dashboard.** The template's dashboard and API are open to anyone
   with the URL until you put Cloudflare Access in front of them (Zero Trust → Access →
   Applications → Self-hosted; bypass `/webhooks`). Its API can change the egress
   policy, so do this before relying on it. Steps:
   `sandbox/upstream/docs/securing-access.md`.

---

## Part 2: commands an assistant can run

All from the `standards-loop` checkout unless a step says otherwise.

### 2.1 Deploy the app Worker

```sh
npm install
npm run typecheck
npm test
```

For stage 1, set the mode to the hosted sandbox: in `wrangler.jsonc` change
`"FIX_MODE": "self_hosted"` to `"FIX_MODE": "cloud"`. Then:

```sh
npx wrangler deploy
```

The output ends with the Worker's URL
(`https://standards-loop.<your-subdomain>.workers.dev`). `curl` it: the response is
`{"name":"standards-loop","ok":true}`. No KV, D1 or queues to create: all state lives
in the Durable Object's SQLite, which the deploy provisions.

### 2.2 Create the agent and environment

Needs Anthropic credentials in the shell (see 1.3).

```sh
npm run provision -- --mode cloud --put-secrets
```

This creates the agent "standards-loop fixer" (model `claude-opus-5-5`; pass
`--model <id>` for another) and a cloud environment with package-registry-only
networking, and sets `FIX_AGENT_ID` and `FIX_ENVIRONMENT_ID` on the Worker. To change
the model or prompt later: `npm run provision -- --agent-id agent_... --model <id>`.

### 2.3 Demo repo

From the `standards-loop-demo` checkout, after 1.5:

1. In `STANDARDS.md`, replace `YOUR-SUBDOMAIN` in the `site:` line with the real
   workers.dev subdomain (the same one as in the app Worker's URL).
2. Commit, open a PR from `v0` to `main`, and merge it. The push to `main` runs the
   Deploy workflow, which publishes `https://standards-loop-demo.<your-subdomain>.workers.dev`.
3. Check the three pages: `/` and `/pricing` are fine, `/bad` has accessibility
   problems, `/slow` takes about a second.

### 2.4 Watch the first loop

After 1.6 and merging the compile PR, on `threepointone/standards-loop-demo` expect,
in order:

1. Three issues, "Standard failing: ..." (latency, dependencies, accessibility), each
   with a table of evidence.
2. A comment on each with a link to its fix session in the Claude Console.
3. For each session that pushes, a pull request "Fix standard: ..." from
   `standards/<slug>`, with the preview job's accessibility check run on it.
4. After you merge one and the deploy finishes, a "Verified against production"
   comment and the issue closes.

Useful while watching:

```sh
npx wrangler tail                       # live Worker and Durable Object logs
gh api repos/threepointone/standards-loop-demo/issues --jq '.[] | "\(.number) \(.title)"'
```

With `ADMIN_TOKEN` set:

```sh
curl -H "authorization: Bearer $ADMIN_TOKEN" https://standards-loop.<sub>.workers.dev/admin/threepointone/standards-loop-demo/status
curl -X POST -H "authorization: Bearer $ADMIN_TOKEN" https://standards-loop.<sub>.workers.dev/admin/threepointone/standards-loop-demo/run/pages-load-fast
curl -X POST -H "authorization: Bearer $ADMIN_TOKEN" https://standards-loop.<sub>.workers.dev/admin/threepointone/standards-loop-demo/sync
```

Each fix session is capped at $100 of list-price spend (`FIX_BUDGET_CENTS`), two
sessions per breach (`MAX_FIX_ATTEMPTS`). With three planted problems the worst case
for the first run is three sessions.

### 2.5 Stage 2: sandbox Worker

*Unverified: the overlay applies cleanly to the pinned template commit, but the result
has not been built or deployed.* Needs Docker running and the Workers Paid plan.

1. Fetch the template at the pinned commit and apply the overlay:

   ```sh
   npm run sandbox:setup
   ```

   This creates `sandbox/upstream/` (git-ignored). See [sandbox/README.md](./sandbox/README.md)
   for exactly what the overlay changes.
2. Deploy it (creates its KV namespaces, D1 database and R2 bucket, builds the
   container image, applies migrations):

   ```sh
   cd sandbox/upstream
   npm run deploy
   ```

   If your login has several accounts, `export CLOUDFLARE_ACCOUNT_ID=...` first. The app
   Worker must already be deployed: the sandbox binds to its `Internal` entrypoint.
3. Do 1.7 (environment, R2 token, second webhook, secrets).
4. Attach the egress policy, so GitHub tokens are injected and the sandbox can reach
   only GitHub, npm and OSV. Do this before enabling Access, or use the dashboard's
   Egress Policies page:

   ```sh
   curl -X PUT https://claude-managed-agents-control-plane.<sub>.workers.dev/api/egress-policies/pol_standards_loop \
     -H 'content-type: application/json' -d @../egress-policy.json
   ```
5. Switch the app over. In `standards-loop/wrangler.jsonc` set `"FIX_MODE": "self_hosted"`,
   make sure `FIX_ENVIRONMENT_ID` is the self-hosted environment (1.7 step 4), then
   `npx wrangler deploy` from `standards-loop`.
6. Trigger a run (`/admin/.../run/<id>`, or reopen a failing standard) and watch both
   Workers with `npx wrangler tail`.

---

## First-run checklist

Things that were tested only against fakes, in rough order of how likely they are to
need a fix on first contact:

- [ ] **Sandbox overlay (stage 2).** Template builds with the overlay; `measure_page` /
  `run_axe` reach the app over the service binding; `git clone` and `git push` succeed
  with the injected token; the egress allow list is sufficient for `npm install`.
- [ ] **Browser Rendering.** `createBrowserContext()` per run and the LCP observer
  behave under `@cloudflare/puppeteer` as they do under local Chromium. Compare a
  scheduled run's numbers with `npm run check` from your laptop.
- [ ] **Managed Agents session.** `sessions.create` accepts the request (budget,
  `initial_events` with the outcome, the `github_repository` resource with an
  installation token as `authorization_token`), and `session.status_idled` reaches
  `/webhooks/anthropic`.
- [ ] **Cloud-mode push.** The agent can `git push` a new branch through the
  `github_repository` resource with a GitHub App installation token (the docs describe
  personal access tokens).
- [ ] **Deployment events.** The demo's workflow produces `deployment_status` events
  with an `environment_url`, for production and for PR previews
  (`wrangler versions upload`).
- [ ] **Manifest flow.** `npm run register-app` completes and the three secrets land.
- [ ] **OSV.** The live API returns what the fixtures assume (`api.osv.dev` was not
  reachable where this was built).
