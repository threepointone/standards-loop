# standards-loop

A GitHub App, running on Cloudflare, that keeps a repository's `STANDARDS.md` true.

You write standards in plain English. The app checks them on a schedule with cheap,
deterministic checks (no model calls). When one fails it opens an issue with the
evidence, starts a [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview)
session to write the fix, opens the pull request, and after the fix is deployed
measures production again before closing the issue.

Detection is cheap and runs all the time. The agent only runs when something is
actually broken, and only to fix it.

This is v0. [What is and is not built](#status) is at the end. To set it up, see
[DEPLOY.md](./DEPLOY.md).

## STANDARDS.md

One file at the root of the repo. Each `##` heading is a standard: a sentence, plus
optional `- key: value` lines that pin down anything the sentence leaves open.

```md
# Standards
site: https://example.com

## Pages load fast
Pages load in under 600 ms.
- pages: /, /pricing
- measure: LCP, p75 of 5 runs, mobile profile
- every: 6h
- on-fail: pr

## Dependencies stay patched
Watch OSV for advisories on our dependencies and ship patches as soon as they land.
- feed: osv
- severity: high and up
- on-fail: pr, auto-merge patch releases when CI is green

## Pages stay accessible
No serious or critical axe violations on any page.
- pages: sitemap
- also-on: every PR preview
- on-fail: pr
```

| Key | Meaning | Default |
|---|---|---|
| `kind` | `latency`, `a11y`, `cve` or `agent` | inferred from the other keys and the sentence |
| `pages` | paths or URLs, comma separated, or `sitemap` | `/` |
| `measure` | latency only: `LCP` or `TTFB`, `median` or `p75`, `N runs`, `mobile` or `desktop` | LCP, median, 5 runs, mobile |
| `threshold` | latency only: `600ms`, `2s` | the number in the sentence |
| `impact` | a11y only: axe impact levels that count | the levels named in the sentence, else serious and critical |
| `feed`, `severity` | cve only: `osv`; lowest severity that counts | `osv`, `high` |
| `every` | `30m`, `6h`, `1d`, `never` | 6h (latency, cve), 24h (a11y) |
| `also-on` | `every PR preview` also runs it against PR preview deployments | off |
| `on-fail` | `pr` (issue, then a fix PR), `issue`, or `none`; add `auto-merge` on a cve standard | `pr` |

## How a loop runs

1. **Compile.** When `STANDARDS.md` changes on the default branch, the app turns each
   standard into a strict spec (kind, URLs, threshold, schedule, failure policy) and
   opens a pull request adding `.standards/compiled.json`, with a table of how it read
   each standard. A deterministic parser does this; Claude (Messages API, structured
   output, a small model) is asked only about standards the parser could not resolve,
   and never overrides a value you wrote. Nothing runs from a standard until that PR is
   merged: the reviewed interpretation is the one that executes.
2. **Check.** Each standard runs on its schedule inside the Worker:
   - `latency`: loads each page N times in a real browser and compares the median or
     p75 LCP (or TTFB) with the budget.
   - `a11y`: runs axe-core on each page and filters by impact.
   - `cve`: reads `package-lock.json` (or `pnpm-lock.yaml`, `yarn.lock`), asks the
     OSV.dev batch API about the exact versions, and filters by severity.
   - `agent`: reserved for standards only a model can judge. Compiled and stored, not
     run in v0.

   A check that cannot run (site down, OSV down) is recorded and changes nothing.
3. **Breach.** One GitHub issue per failing standard, created once and then kept up to
   date with the latest evidence. If the policy is `pr`, and there is no fix PR or
   session already in flight, the app starts a Managed Agents session with a $100
   budget, the standard as a graded outcome rubric (plus "tests pass"), and
   instructions to work on the branch `standards/<slug>` and push.
4. **Fix.** When the Managed Agents webhook says the session went idle, the app looks
   at it. If the branch was pushed, it opens the PR with the agent's report and links
   it from the issue. If not, it posts what the agent reported. Two attempts per
   breach, then it waits for a human.
5. **Verify.** After the PR merges, the next successful production deployment
   (`deployment_status`) triggers a re-check against production; a timer does the same
   15 minutes after the merge in case no deployment event arrives. Passing closes the
   issue. Still failing says so on the issue and tries again.

Along the way:

- **PR previews.** When a pull request's preview deployment succeeds, standards with
  `also-on: every PR preview` run against the preview URL and report as check runs on
  the PR. A failing preview never opens an issue or starts an agent.
- **Auto-merge.** A cve fix PR can be merged automatically when every advisory had a
  patch-level fix, the PR touches only `package.json` and lockfiles, and CI is green.
  It is off unless the standard says `auto-merge` *and* the deployment sets
  `AUTO_MERGE_ENABLED` to `"true"`.
- **Lost webhooks.** Every scheduled run first looks at any fix session still recorded
  as running, so a dropped delivery delays a PR by at most one check interval.

## Architecture

```
GitHub ── webhooks ──▶ ┌────────────────────────── standards-loop Worker ─────────────────────────┐
(push, pull_request,   │ verify signature ─▶ RepoAgent (one Durable Object per repo, Agents SDK)  │
 deployment_status,    │                      SQLite: compiled standards, loops, measurements     │
 installation)         │                      alarms: schedules, deferred webhook work            │
                       │                        │                                                 │
Claude Managed Agents ─┼─ webhook (idle) ───────┤   checks ─▶ Browser Rendering (LCP, axe)        │
                       │                        │          ─▶ OSV.dev, GitHub contents API        │
                       │                        └─ fix ────▶ Managed Agents API (sessions)        │
                       │  `Internal` RPC entrypoint (service binding only)                        │
                       └───────────────▲──────────────────────────────────────────────────────────┘
                                       │ measure_page / run_axe, GitHub token for one repo
                       ┌───────────────┴──────────────────┐
                       │ sandbox Worker (self-hosted mode)│  Cloudflare's claude-managed-agents
                       │ container per session + egress   │  template + a small overlay (sandbox/)
                       └──────────────────────────────────┘
```

| Path | What it is |
|---|---|
| `src/index.ts` | Worker entry: webhook routes, admin routes, the `Internal` RPC entrypoint |
| `src/repo-agent.ts` | The per-repo Durable Object: wiring, schedules, alarms |
| `src/loop/engine.ts` | The loop logic, written against interfaces so it is testable with fakes |
| `src/loop/store.ts` | State: SQLite in the Durable Object, in-memory for tests |
| `src/standards/` | `STANDARDS.md` parser, model gap-filling, `compiled.json` validation |
| `src/checks/` | latency, a11y and cve checks; lockfile readers; OSV client |
| `src/measure/` | The browser behind one `Measurer` interface: Browser Rendering in the Worker, Playwright locally |
| `src/fix/` | The agent step behind one `Fixer` interface: prompt, rubric, Managed Agents client, agent definition |
| `src/github/` | App JWT (RS256 in WebCrypto, PKCS#1 keys accepted), installation tokens, REST client, webhook verification |
| `sandbox/` | Overlay and setup script for the self-hosted sandbox Worker |
| `scripts/` | Register the GitHub App, provision the agent, run checks locally |
| `app.json` | GitHub App manifest |

### Two ways to run the agent

Set by the `FIX_MODE` var; everything else is the same.

| | `self_hosted` | `cloud` |
|---|---|---|
| Sandbox | A container on your Cloudflare account, from [cloudflare/claude-managed-agents](https://github.com/cloudflare/claude-managed-agents) | Hosted by Anthropic |
| Repo | The agent clones it (self-hosted environments reject the `github_repository` resource) | Mounted as a `github_repository` resource |
| GitHub credentials | Added to git requests by the sandbox's egress layer, which asks this Worker for a token over a service binding. Only issued while a fix session is running for that repo, scoped to it, `contents: write` | Held by Anthropic's git proxy, scoped the same way |
| `measure_page`, `run_axe` | Answered by the sandbox Worker, which calls this Worker over the service binding | Answered by this Worker when the session pauses for them |

In both modes the agent never sees a token, and the pull request is opened by this
Worker, not by the agent.

## Develop

```sh
npm install
npm run typecheck          # wrangler types + tsc
npm test                   # unit tests (Node) + Workers-runtime tests (workerd)
npm run test:integration   # real Chromium + axe against ../standards-loop-demo under wrangler dev
npm run check -- --standards ../standards-loop-demo/STANDARDS.md --site http://localhost:8787
npx wrangler deploy --dry-run
```

The integration tests and `npm run check` use Playwright. They look for a browser in
this order: `$CHROMIUM_PATH`, the Chromium from `npx playwright install chromium`, a
system Chrome.

## Status

Built and tested: the parser and compile PR, all three checks, the issue and PR
bookkeeping, the Managed Agents client for both modes, webhook verification for GitHub
and Managed Agents, App authentication, the Durable Object, auto-merge, PR preview
checks, the local CLI, and the sandbox overlay.

Not yet run against the real services: this was built without Cloudflare, Anthropic or
GitHub App credentials, so the first deploy is also the first time the Worker talks to
Browser Rendering, the Managed Agents API and a real installation. The sandbox overlay
has been applied to the template but not built or deployed. See the checklist at the
end of [DEPLOY.md](./DEPLOY.md).

Not built: `agent`-kind standards (compiled, stored, never run), ecosystems other than
npm, CPU and network throttling for the mobile profile, and any UI.
