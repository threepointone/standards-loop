# sandbox

The self-hosted sandbox for fix sessions (`FIX_MODE=self_hosted`): Cloudflare's
[claude-managed-agents](https://github.com/cloudflare/claude-managed-agents) template,
deployed as its own Worker, with a small overlay.

The template is alpha and moves quickly, so it is not vendored. `setup.mjs` clones it at
a pinned commit into `sandbox/upstream/` (git-ignored) and applies the overlay. Every
patch checks that its anchor text exists, so a template change fails at setup time, not
at deploy time. To move to a newer template: change `COMMIT` in `setup.mjs`, run it, and
fix any anchor it reports.

```sh
npm run sandbox:setup        # from the repo root; then see DEPLOY.md 2.5
```

Status: the overlay applies cleanly to the pinned commit. The patched template has not
been built or deployed (its SDK dependency could not be downloaded where this was
written).

## What the overlay changes

| File in the template | Change | Why |
|---|---|---|
| `src/tools/custom-tools.ts` | Replaced by `overlay/src/tools/custom-tools.ts` | Defines `measure_page` and `run_axe`. Both call the app Worker, so the agent measures with the code the scheduled checks use |
| `src/egress/standards-github.ts` | New file | Adds a GitHub installation token to requests for one repository |
| `src/egress/handler.ts` | Two lines: import the hook, call it after the Anthropic control-plane bypass | Runs the hook on every outbound request that reaches the policy handler |
| `wrangler.jsonc` | Adds a `STANDARDS_APP` service binding to the app Worker's `Internal` entrypoint; blanks the maintainers' KV and D1 ids | The binding is how both features reach the app. Blank ids let the template's own scripts create the resources in your account |

`egress-policy.json` is the policy to attach after deploying (DEPLOY.md 2.5 step 4).
The template only runs its egress handler for sessions that have a policy, so the
policy is what switches token injection on. It also limits the sandbox to GitHub, npm
and OSV.

## How the agent gets GitHub access without holding a token

1. The agent runs `git clone https://github.com/<owner>/<repo>.git` with no credentials.
2. The sandbox container's outbound HTTPS is intercepted by the sandbox Worker
   (`interceptHttps`, part of the template).
3. For `github.com/<owner>/<repo>` and `api.github.com/repos/<owner>/<repo>`, the hook
   calls `env.STANDARDS_APP.mintRepoToken(owner, repo)`.
4. The app Worker's `Internal` entrypoint is reachable only over a service binding. It
   asks that repo's Durable Object, which returns an installation token only if the App
   is installed there *and* a fix session is running for that repo right now. The token
   is scoped to that one repository with `contents: write`.
5. The hook sets the `Authorization` header and forwards the request. Without a token
   the request goes out unchanged.

The token never enters the container. A prompt-injected agent can still push to the
repository it is fixing while its session runs, which is the point of the session; it
cannot push anywhere else, and the pull request is opened by the app, not the agent.

## Limits worth knowing

- `measure_page` and `run_axe` run in Browser Rendering, outside the container, so they
  can only load public URLs. The agent cannot measure a server on its own localhost
  with them; the prompt says so and tells it to verify locally by other means. The real
  verification is the app's re-check after deploy, plus the PR preview check run.
- The template decides MicroVM or Isolate per agent from its own database. An agent
  created through the Anthropic API (as `npm run provision` does) gets the default,
  MicroVM, which is what a job that runs `git` and `npm` needs.
- The template's dashboard is open until you put Cloudflare Access in front of it.
