import { beforeEach, describe, expect, it } from "vitest";
import { compareSemver } from "../../src/checks/osv";
import type { Fixer, FixStatus } from "../../src/fix/fixer";
import type { FixRequest } from "../../src/fix/prompt";
import { COMPILE_BRANCH, LoopEngine } from "../../src/loop/engine";
import { MemoryStore } from "../../src/loop/store";
import type { AxeViolation, Measurer } from "../../src/measure/types";
import { compileStandards } from "../../src/standards/compile";
import { parseStandards, serializeCompiled } from "../../src/standards/parse";
import { FakeGitHub } from "../fixtures/github";
import { fakeOsv, LODASH_VULNS } from "../fixtures/osv";

const STANDARDS = `# Standards
site: https://demo.test

## Pages load fast
Pages load in under 600 ms.
- pages: /, /slow
- measure: LCP, median of 3 runs

## Dependencies stay patched
Watch OSV for advisories on our dependencies.
- feed: osv
- severity: high and up
- on-fail: pr, auto-merge patch releases when CI is green

## Pages stay accessible
No serious or critical axe violations on any page.
- pages: /, /bad
- also-on: every PR preview
- on-fail: pr
`;
const COMPILED = serializeCompiled(parseStandards(STANDARDS));
const lock = (version: string) => JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/lodash": { version } } });
const pkg = (version: string) => JSON.stringify({ dependencies: { lodash: version } });

/** A site whose behaviour tests can change: per-origin LCP and axe results. */
class FakeSite implements Measurer {
  lcp: Record<string, number> = { "https://demo.test/": 120, "https://demo.test/slow": 950 };
  axe: Record<string, AxeViolation[]> = {
    "https://demo.test/": [],
    "https://demo.test/bad": [{ id: "image-alt", impact: "critical", help: "Images must have alternative text", helpUrl: "https://axe.test/image-alt", nodes: 1, targets: ["img"] }],
  };
  down = false;
  async measurePage(url: string, options: { runs: number }) {
    if (this.down || this.lcp[url] === undefined) throw new Error("net::ERR_CONNECTION_REFUSED");
    return Array.from({ length: options.runs }, () => ({ status: 200, ttfbMs: 10, lcpMs: this.lcp[url]! }));
  }
  async runAxe(url: string) {
    if (this.down || this.axe[url] === undefined) throw new Error("net::ERR_CONNECTION_REFUSED");
    return this.axe[url]!;
  }
}

class FakeFixer implements Fixer {
  started: FixRequest[] = [];
  next: FixStatus = { state: "done", report: "Removed the artificial delay.", outcome: "satisfied", costUsd: "3.10" };
  failStart: string | null = null;
  async start(request: FixRequest) {
    if (this.failStart) throw new Error(this.failStart);
    this.started.push(request);
    return { sessionId: `sesn_${this.started.length}`, url: `https://console.test/sesn_${this.started.length}` };
  }
  async settle() {
    return this.next;
  }
}

let github: FakeGitHub;
let store: MemoryStore;
let site: FakeSite;
let fixer: FakeFixer;
let clock: number;

function engine(config: { autoMergeEnabled?: boolean; maxAttempts?: number; fixer?: Fixer | null } = {}) {
  return new LoopEngine({
    repo: { owner: "acme", repo: "site" },
    store,
    github,
    fixer: config.fixer === undefined ? fixer : config.fixer,
    checks: {
      measurer: () => site,
      readFile: async (path) => (await github.getFile(path))?.content ?? null,
      fetch: fakeOsv(LODASH_VULNS, compareSemver).fetch,
    },
    compile: (md) => compileStandards(md),
    now: () => clock,
    config,
  });
}

beforeEach(() => {
  github = new FakeGitHub({ "STANDARDS.md": STANDARDS, ".standards/compiled.json": COMPILED, "package.json": pkg("4.17.15"), "package-lock.json": lock("4.17.15") });
  store = new MemoryStore();
  site = new FakeSite();
  fixer = new FakeFixer();
  clock = Date.UTC(2026, 0, 1);
});

describe("compile step", () => {
  it("opens a PR adding .standards/compiled.json when there is none", async () => {
    github = new FakeGitHub({ "STANDARDS.md": STANDARDS });
    const e = engine();
    const synced = await e.bootstrap();
    expect(synced.standards).toEqual([]);
    expect(github.pulls).toHaveLength(1);
    expect(github.pulls[0]).toMatchObject({ title: "Compile STANDARDS.md", base: "main", head: { ref: COMPILE_BRANCH }, files: [".standards/compiled.json"] });
    expect(github.pulls[0]!.body).toContain("| Pages load fast | latency | median LCP ≤ 600 ms over 3 runs (mobile)");
    expect(github.pulls[0]!.body).toContain("pr + auto-merge patches");
    expect(await github.getFile(".standards/compiled.json", COMPILE_BRANCH)).toEqual(expect.objectContaining({ content: COMPILED }));
    // Nothing runs until a human merges the interpretation.
    expect(e.compiled()).toBeNull();
  });

  it("does nothing when compiled.json already matches", async () => {
    const result = await engine().proposeCompile();
    expect(result).toEqual({ pr: null, reason: "compiled.json is up to date" });
    expect(github.pulls).toHaveLength(0);
  });

  it("updates the open compile PR instead of opening a second one", async () => {
    github = new FakeGitHub({ "STANDARDS.md": STANDARDS });
    const e = engine();
    await e.proposeCompile();
    github.push("main", { "STANDARDS.md": STANDARDS.replace("600 ms", "500 ms") });
    const { resync } = await e.onPush(["STANDARDS.md"]);
    expect(resync).toBeNull();
    expect(github.pulls).toHaveLength(1);
    expect((await github.getFile(".standards/compiled.json", COMPILE_BRANCH))!.content).toContain('"thresholdMs": 500');
  });

  it("loads compiled.json when it lands on the default branch", async () => {
    const e = engine();
    const { resync, rerun } = await e.onPush([".standards/compiled.json", "package-lock.json"]);
    expect(resync).toMatchObject({ changed: true });
    expect(resync!.standards.map((s) => s.id)).toEqual(["pages-load-fast", "dependencies-stay-patched", "pages-stay-accessible"]);
    expect(rerun).toEqual(["dependencies-stay-patched"]);
    expect((await e.onPush([".standards/compiled.json"])).resync).toMatchObject({ changed: false });
  });

  it("keeps the last good standards when compiled.json is invalid", async () => {
    const e = engine();
    await e.syncCompiled();
    github.push("main", { ".standards/compiled.json": '{"version":1,"standards":[{"id":"Bad Id"}]}' });
    const synced = await e.syncCompiled();
    expect(synced.changed).toBe(false);
    expect(synced.standards).toHaveLength(3);
    expect(e.status().compileError).toMatch(/bad id/);
  });
});

describe("a breach", () => {
  it("opens one issue with the evidence and starts one fix session", async () => {
    const e = engine();
    await e.syncCompiled();
    const result = await e.runStandard("pages-load-fast", "schedule");
    expect(result).toMatchObject({ ok: false });

    expect(github.issues).toHaveLength(1);
    const issue = github.issues[0]!;
    expect(issue.title).toBe("Standard failing: Pages load fast");
    expect(issue.body).toContain("<!-- standards-loop:pages-load-fast -->");
    expect(issue.body).toContain("| https://demo.test/slow | 950 ms | 600 ms |");
    expect(issue.comments).toEqual(["Started a fix session (attempt 1 of 2) on branch `standards/pages-load-fast`: https://console.test/sesn_1"]);

    expect(fixer.started).toHaveLength(1);
    expect(fixer.started[0]).toMatchObject({
      repo: { owner: "acme", repo: "site", defaultBranch: "main" },
      branch: "standards/pages-load-fast",
      issueNumber: issue.number,
      site: "https://demo.test",
    });
    expect(store.getLoop("pages-load-fast")).toMatchObject({ status: "failing", sessionId: "sesn_1", attempts: 1, issueNumber: issue.number });
    expect(store.measurements).toHaveLength(1);
  });

  it("refreshes the same issue and does not start a second session while one is running", async () => {
    const e = engine();
    await e.syncCompiled();
    await e.runStandard("pages-load-fast", "schedule");
    clock += 6 * 3600_000;
    fixer.next = { state: "running" };
    site.lcp["https://demo.test/slow"] = 1200;
    await e.runStandard("pages-load-fast", "schedule");
    expect(github.issues).toHaveLength(1);
    expect(github.issues[0]!.body).toContain("1200 ms");
    expect(github.issues[0]!.body).toContain("failing since 2026-01-01T00:00:00.000Z");
    expect(github.issues[0]!.comments).toHaveLength(1);
    expect(fixer.started).toHaveLength(1);
  });

  it("stops at the issue when the policy is `issue`, and does nothing for `none`", async () => {
    const md = STANDARDS.replace("- measure: LCP, median of 3 runs", "- measure: LCP, median of 3 runs\n- on-fail: issue").replace("- also-on: every PR preview\n- on-fail: pr", "- on-fail: none");
    github.push("main", { ".standards/compiled.json": serializeCompiled(parseStandards(md)) });
    const e = engine();
    await e.syncCompiled();
    await e.runStandard("pages-load-fast", "schedule");
    await e.runStandard("pages-stay-accessible", "schedule");
    expect(github.issues.map((i) => i.title)).toEqual(["Standard failing: Pages load fast"]);
    expect(fixer.started).toHaveLength(0);
    expect(store.getLoop("pages-stay-accessible").status).toBe("failing");
  });

  it("stops at the issue when no agent is configured", async () => {
    const e = engine({ fixer: null });
    await e.syncCompiled();
    await e.runStandard("pages-load-fast", "schedule");
    expect(github.issues).toHaveLength(1);
    expect(github.issues[0]!.comments).toEqual([]);
  });

  it("treats an unreachable site as inconclusive", async () => {
    const e = engine();
    await e.syncCompiled();
    site.down = true;
    const result = await e.runStandard("pages-load-fast", "schedule");
    expect(result!.error).toBeTruthy();
    expect(github.issues).toHaveLength(0);
    expect(store.getLoop("pages-load-fast").status).toBe("unknown");
  });

  it("reports a session that could not start, on the issue", async () => {
    fixer.failStart = "environment env_x not found";
    const e = engine();
    await e.syncCompiled();
    await e.runStandard("pages-load-fast", "schedule");
    expect(github.issues[0]!.comments).toEqual(["Could not start a fix session: environment env_x not found"]);
    expect(store.getLoop("pages-load-fast")).toMatchObject({ sessionId: null, attempts: 0 });
  });
});

describe("when the agent session ends", () => {
  async function breached() {
    const e = engine();
    await e.syncCompiled();
    await e.runStandard("pages-load-fast", "schedule");
    return e;
  }

  it("opens the PR and links it to the issue if the branch was pushed", async () => {
    const e = await breached();
    github.push("standards/pages-load-fast", { "src/index.js": "// no more delay" });
    await e.onSessionEvent("sesn_1");

    const issue = github.issues[0]!;
    expect(github.pulls).toHaveLength(1);
    const pr = github.pulls[0]!;
    expect(pr).toMatchObject({ title: "Fix standard: Pages load fast", base: "main", head: { ref: "standards/pages-load-fast" } });
    expect(pr.body).toContain("Removed the artificial delay.");
    expect(pr.body).toContain(`Refs #${issue.number}`);
    expect(issue.comments.at(-1)).toBe(`Fix proposed in #${pr.number}. Session cost (list price): $3.10.`);
    expect(store.getLoop("pages-load-fast")).toMatchObject({ sessionId: null, prNumber: pr.number });

    // A redelivered webhook is a no-op.
    await e.onSessionEvent("sesn_1");
    expect(github.pulls).toHaveLength(1);
    // And a still-failing scheduled run does not start another session while the PR is open.
    await e.runStandard("pages-load-fast", "schedule");
    expect(fixer.started).toHaveLength(1);
  });

  it("comments with the agent's report if nothing was pushed", async () => {
    const e = await breached();
    fixer.next = { state: "done", report: "The delay is in a vendored upstream I cannot change.\nSecond line.", outcome: "max_iterations_reached", costUsd: "41.00" };
    await e.onSessionEvent("sesn_1");
    expect(github.pulls).toHaveLength(0);
    expect(github.issues[0]!.comments.at(-1)).toBe(
      "The fix session finished without pushing a fix. Session cost (list price): $41.00.\n\nWhat the agent reported:\n\n> The delay is in a vendored upstream I cannot change.\n> Second line.",
    );
    expect(store.getLoop("pages-load-fast")).toMatchObject({ sessionId: null, prNumber: null });
  });

  it("does not mistake a stale branch from an earlier attempt for a new push", async () => {
    github.push("standards/pages-load-fast", { "src/index.js": "// old attempt" });
    const e = await breached();
    fixer.next = { state: "budget", report: "Ran out of budget.", costUsd: "100.02" };
    await e.onSessionEvent("sesn_1");
    expect(github.pulls).toHaveLength(0);
    expect(github.issues[0]!.comments.at(-1)).toContain("hit its budget before pushing a fix");
  });

  it("waits while the session is still running (tool call answered)", async () => {
    const e = await breached();
    fixer.next = { state: "running" };
    await e.onSessionEvent("sesn_1");
    expect(store.getLoop("pages-load-fast").sessionId).toBe("sesn_1");
    expect(github.issues[0]!.comments).toHaveLength(1);
  });

  it("reconciles a lost webhook on the next scheduled run", async () => {
    const e = await breached();
    github.push("standards/pages-load-fast", { "src/index.js": "// no more delay" });
    // No onSessionEvent call: the delivery never arrived.
    await e.runStandard("pages-load-fast", "schedule");
    expect(github.pulls).toHaveLength(1);
    expect(store.getLoop("pages-load-fast")).toMatchObject({ sessionId: null, prNumber: github.pulls[0]!.number });
    expect(fixer.started).toHaveLength(1);
  });

  it("gives up after maxAttempts and says so once", async () => {
    const e = await breached();
    fixer.next = { state: "done", report: "No luck.", outcome: null, costUsd: null };
    await e.onSessionEvent("sesn_1");
    await e.runStandard("pages-load-fast", "schedule"); // attempt 2
    expect(fixer.started).toHaveLength(2);
    await e.onSessionEvent("sesn_2");
    await e.runStandard("pages-load-fast", "schedule");
    await e.runStandard("pages-load-fast", "schedule");
    expect(fixer.started).toHaveLength(2);
    expect(github.issues[0]!.comments.filter((c) => c.startsWith("Stopping here"))).toHaveLength(1);
  });
});

describe("after the fix PR closes", () => {
  async function withOpenPr() {
    const e = engine();
    await e.syncCompiled();
    await e.runStandard("pages-load-fast", "schedule");
    github.push("standards/pages-load-fast", { "src/index.js": "// no more delay" });
    await e.onSessionEvent("sesn_1");
    return { e, pr: github.pulls[0]!, issue: github.issues[0]! };
  }

  it("merged + production deploy + passing: verifies and closes the issue", async () => {
    const { e, pr, issue } = await withOpenPr();
    github.merge(pr.number);
    expect(await e.onPullRequestClosed(pr.number, true)).toEqual({ recheckNow: null, verifyLater: "pages-load-fast" });
    expect(issue.state).toBe("open"); // not closed until production is re-checked

    site.lcp["https://demo.test/slow"] = 140;
    const deployed = await e.onDeployment({ sha: (await github.getBranchSha("main"))!, ref: "main", environment: "production", url: "https://demo.test" });
    expect(deployed).toEqual({ kind: "production", ran: ["pages-load-fast"] });
    expect(issue.state).toBe("closed");
    expect(issue.comments.at(-1)).toContain("Verified against production: **Pages load fast** holds again.");
    expect(store.getLoop("pages-load-fast")).toMatchObject({ status: "ok", verifyPending: false, attempts: 0, prNumber: null });
  });

  it("merged but still failing after deploy: says so and tries again", async () => {
    const { e, pr, issue } = await withOpenPr();
    github.merge(pr.number);
    await e.onPullRequestClosed(pr.number, true);
    await e.onDeployment({ sha: "whatever", ref: "refs/heads/main", environment: "production", url: null });
    expect(issue.state).toBe("open");
    expect(issue.comments).toContainEqual(expect.stringContaining("Re-checked production after the fix was merged: still failing."));
    expect(fixer.started).toHaveLength(2);
  });

  it("reopens the issue if a human closed it and the standard fails again", async () => {
    const { e, pr, issue } = await withOpenPr();
    github.merge(pr.number);
    await e.onPullRequestClosed(pr.number, true);
    issue.state = "closed";
    await e.runStandard("pages-load-fast", "schedule");
    expect(issue.state).toBe("open");
    expect(github.issues).toHaveLength(1);
  });

  it("closed without merging: no more automatic attempts for this breach", async () => {
    const { e, pr, issue } = await withOpenPr();
    github.pulls[0]!.state = "closed";
    expect(await e.onPullRequestClosed(pr.number, false)).toEqual({ recheckNow: null, verifyLater: null });
    expect(issue.comments.at(-1)).toContain("was closed without merging");
    await e.runStandard("pages-load-fast", "schedule");
    expect(fixer.started).toHaveLength(1);
  });

  it("ignores PRs that are not fix PRs, and non-production deployments", async () => {
    const { e } = await withOpenPr();
    expect(await e.onPullRequestClosed(9999, true)).toEqual({ recheckNow: null, verifyLater: null });
    expect(await e.onDeployment({ sha: "zzz", ref: "feature/x", environment: "staging", url: "https://staging.test" })).toEqual({ kind: "ignored", ran: [] });
  });
});

describe("PR previews", () => {
  it("runs PR-enabled standards against the preview URL and posts check runs", async () => {
    const e = engine();
    await e.syncCompiled();
    github.push("feature", { "public/bad.html": "<img>" });
    const pr = await github.createPull({ title: "Feature", body: "", head: "feature", base: "main" });
    site.axe["https://preview-1.demo.test/"] = [];
    site.axe["https://preview-1.demo.test/bad"] = site.axe["https://demo.test/bad"]!;

    const result = await e.onDeployment({ sha: pr.head.sha, ref: "feature", environment: "preview", url: "https://preview-1.demo.test" });
    expect(result).toEqual({ kind: "preview", ran: ["pages-stay-accessible"] });
    expect(github.checkRuns).toHaveLength(1);
    expect(github.checkRuns[0]).toMatchObject({ name: "standards: Pages stay accessible", headSha: pr.head.sha, conclusion: "failure", title: "1 axe violation(s) on 1 of 2 page(s)" });
    expect(github.checkRuns[0]!.summary).toContain("https://preview-1.demo.test/bad");
    // A failing preview is the PR author's to fix: no issue, no agent.
    expect(github.issues).toHaveLength(0);
    expect(fixer.started).toHaveLength(0);

    site.axe["https://preview-1.demo.test/bad"] = [];
    await e.onDeployment({ sha: pr.head.sha, ref: "feature", environment: "preview", url: "https://preview-1.demo.test" });
    expect(github.checkRuns[1]).toMatchObject({ conclusion: "success" });
  });
});

describe("dependency standards", () => {
  async function cvePr(config: { autoMergeEnabled?: boolean } = {}) {
    const e = engine(config);
    await e.syncCompiled();
    await e.runStandard("dependencies-stay-patched", "schedule");
    return e;
  }

  it("flags lodash 4.17.15 and re-checks from the repo as soon as the fix merges", async () => {
    const e = await cvePr();
    const issue = github.issues[0]!;
    expect(issue.title).toBe("Standard failing: Dependencies stay patched");
    expect(issue.body).toContain("GHSA-35jh-r3h4-6jhm");
    expect(store.getLoop("dependencies-stay-patched").patchOnly).toBe(true);

    github.push("standards/dependencies-stay-patched", { "package.json": pkg("4.17.21"), "package-lock.json": lock("4.17.21") });
    await e.onSessionEvent("sesn_1");
    const pr = github.pulls[0]!;
    github.merge(pr.number);
    const next = await e.onPullRequestClosed(pr.number, true);
    expect(next).toEqual({ recheckNow: "dependencies-stay-patched", verifyLater: null });
    await e.runStandard(next.recheckNow!, "merge");
    expect(issue.state).toBe("closed");
  });

  it("auto-merge is off unless the deployment enables it", async () => {
    const e = await cvePr();
    github.push("standards/dependencies-stay-patched", { "package.json": pkg("4.17.21"), "package-lock.json": lock("4.17.21") });
    await e.onSessionEvent("sesn_1");
    expect(e.autoMergeCandidates()).toEqual([]);
    expect(await e.tryAutoMerge("dependencies-stay-patched")).toEqual({ merged: false, reason: "auto-merge is disabled" });
  });

  it("auto-merges a patch bump only when CI is green and only dependency files changed", async () => {
    const e = await cvePr({ autoMergeEnabled: true });
    github.push("standards/dependencies-stay-patched", { "package.json": pkg("4.17.21"), "package-lock.json": lock("4.17.21") });
    await e.onSessionEvent("sesn_1");
    const pr = github.pulls[0]!;
    expect(e.autoMergeCandidates()).toEqual(["dependencies-stay-patched"]);

    expect(await e.tryAutoMerge("dependencies-stay-patched")).toEqual({ merged: false, reason: "no CI checks on the PR" });
    github.ci.set(pr.head.sha, [{ name: "test", status: "in_progress", conclusion: null, app: "github-actions" }]);
    expect(await e.tryAutoMerge("dependencies-stay-patched")).toEqual({ merged: false, reason: "CI still running" });
    github.ci.set(pr.head.sha, [{ name: "test", status: "completed", conclusion: "failure", app: "github-actions" }]);
    expect(await e.tryAutoMerge("dependencies-stay-patched")).toEqual({ merged: false, reason: "CI is not green" });
    github.ci.set(pr.head.sha, [{ name: "test", status: "completed", conclusion: "success", app: "github-actions" }, { name: "standards: Pages stay accessible", status: "completed", conclusion: "failure", app: "standards-loop" }]);
    expect(await e.tryAutoMerge("dependencies-stay-patched")).toEqual({ merged: true, reason: "merged" });
    expect(github.pulls[0]!.merged).toBe(true);
  });

  it("refuses to auto-merge a PR that touches anything else", async () => {
    const e = await cvePr({ autoMergeEnabled: true });
    github.push("standards/dependencies-stay-patched", { "package.json": pkg("4.17.21"), "package-lock.json": lock("4.17.21"), "src/index.js": "// surprise" });
    await e.onSessionEvent("sesn_1");
    github.ci.set(github.pulls[0]!.head.sha, [{ name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    expect(await e.tryAutoMerge("dependencies-stay-patched")).toEqual({ merged: false, reason: "PR touches more than dependency files: src/index.js" });
  });

  it("never auto-merges a latency fix", async () => {
    const e = engine({ autoMergeEnabled: true });
    await e.syncCompiled();
    await e.runStandard("pages-load-fast", "schedule");
    expect(await e.tryAutoMerge("pages-load-fast")).toEqual({ merged: false, reason: "standard does not allow auto-merge" });
  });
});
