// The loop itself: what happens when STANDARDS.md changes, a check runs, an
// agent session ends, a PR closes or a deployment lands. Pure orchestration
// over four interfaces (Store, GitHub, Fixer, CheckDeps) so every path can be
// tested with fakes.

import { runCheck, type CheckDeps } from "../checks/run";
import type { CheckResult } from "../checks/types";
import type { Fixer, FixStatus } from "../fix/fixer";
import { fixBranch } from "../fix/prompt";
import type { GitHub, RepoRef } from "../github/client";
import { serializeCompiled, validateCompiled } from "../standards/parse";
import { COMPILED_PATH, STANDARDS_PATH, type CompiledStandard, type CompiledStandards } from "../standards/types";
import type { LoopState, Store } from "./store";

export const COMPILE_BRANCH = "standards-loop/compile";
const LOCKFILE_RE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/;

export interface EngineConfig {
  /** Fix sessions allowed per breach before the loop waits for a human. */
  maxAttempts: number;
  /** Deployment-wide switch for auto-merging CVE patch PRs. Off by default. */
  autoMergeEnabled: boolean;
}

export interface EngineDeps {
  repo: RepoRef;
  store: Store;
  github: GitHub;
  /** null when no agent is configured: the loop then stops at the issue. */
  fixer: Fixer | null;
  checks: CheckDeps;
  compile(markdown: string): Promise<CompiledStandards>;
  now?: () => number;
  config?: Partial<EngineConfig>;
}

export interface DeploymentEvent {
  sha: string;
  ref: string;
  environment: string;
  /** Where the deployment is reachable, if the deployer reported it. */
  url: string | null;
}

export type SyncResult = { changed: boolean; standards: CompiledStandard[] };

export class LoopEngine {
  private repo: RepoRef;
  private store: Store;
  private github: GitHub;
  private fixer: Fixer | null;
  private checks: CheckDeps;
  private compile: (markdown: string) => Promise<CompiledStandards>;
  private now: () => number;
  private config: EngineConfig;

  constructor(deps: EngineDeps) {
    this.repo = deps.repo;
    this.store = deps.store;
    this.github = deps.github;
    this.fixer = deps.fixer;
    this.checks = deps.checks;
    this.compile = deps.compile;
    this.now = deps.now ?? Date.now;
    this.config = { maxAttempts: 2, autoMergeEnabled: false, ...deps.config };
  }

  // ---- standards -----------------------------------------------------------

  compiled(): CompiledStandards | null {
    return this.store.getMeta<CompiledStandards>("compiled");
  }

  standard(id: string): CompiledStandard | null {
    return this.compiled()?.standards.find((s) => s.id === id) ?? null;
  }

  private async defaultBranch(): Promise<string> {
    let branch = this.store.getMeta<string>("defaultBranch");
    if (!branch) {
      branch = await this.github.getDefaultBranch();
      this.store.setMeta("defaultBranch", branch);
    }
    return branch;
  }

  /** First contact with a repo (install) or a manual resync. */
  async bootstrap(): Promise<SyncResult> {
    this.store.setMeta("defaultBranch", await this.github.getDefaultBranch());
    const synced = await this.syncCompiled();
    await this.proposeCompile();
    return synced;
  }

  /** Load `.standards/compiled.json` from the default branch: the reviewed interpretation is what runs. */
  async syncCompiled(): Promise<SyncResult> {
    const file = await this.github.getFile(COMPILED_PATH);
    const before = JSON.stringify(this.compiled());
    if (!file) {
      this.store.setMeta("compiled", null);
      return { changed: before !== "null", standards: [] };
    }
    let compiled: CompiledStandards;
    try {
      compiled = validateCompiled(JSON.parse(file.content));
    } catch (error) {
      this.store.setMeta("compileError", error instanceof Error ? error.message : String(error));
      return { changed: false, standards: this.compiled()?.standards ?? [] };
    }
    this.store.setMeta("compileError", null);
    this.store.setMeta("compiled", compiled);
    return { changed: before !== JSON.stringify(compiled), standards: compiled.standards };
  }

  /**
   * Compile STANDARDS.md and, if the result differs from the committed
   * `.standards/compiled.json`, open (or update) a PR so a human reviews the
   * interpretation before it takes effect.
   */
  async proposeCompile(): Promise<{ pr: number | null; reason: string }> {
    const source = await this.github.getFile(STANDARDS_PATH);
    if (!source) return { pr: null, reason: "no STANDARDS.md" };
    const compiled = await this.compile(source.content);
    const next = serializeCompiled(compiled);
    const current = await this.github.getFile(COMPILED_PATH);
    if (current && current.content === next) return { pr: null, reason: "compiled.json is up to date" };

    const base = await this.defaultBranch();
    const baseSha = await this.github.getBranchSha(base);
    if (!baseSha) throw new Error(`default branch ${base} not found`);
    // Always restart the compile branch from the tip of the default branch.
    if ((await this.github.getBranchSha(COMPILE_BRANCH)) === null) await this.github.createBranch(COMPILE_BRANCH, baseSha);
    else await this.github.updateBranch(COMPILE_BRANCH, baseSha);
    await this.github.putFile({
      path: COMPILED_PATH,
      content: next,
      message: "Compile STANDARDS.md",
      branch: COMPILE_BRANCH,
      sha: current?.sha,
    });

    const existing = await this.github.findOpenPull(COMPILE_BRANCH);
    if (existing) return { pr: existing.number, reason: "updated existing compile PR" };
    const pr = await this.github.createPull({
      title: "Compile STANDARDS.md",
      head: COMPILE_BRANCH,
      base,
      body: compileBody(compiled),
    });
    return { pr: pr.number, reason: "opened compile PR" };
  }

  /** A push to the default branch. Returns what the caller should do about schedules. */
  async onPush(changedPaths: string[]): Promise<{ resync: SyncResult | null; rerun: string[] }> {
    let resync: SyncResult | null = null;
    if (changedPaths.includes(COMPILED_PATH)) resync = await this.syncCompiled();
    if (changedPaths.includes(STANDARDS_PATH)) await this.proposeCompile();
    // Dependency changes can fix or introduce advisories right away.
    const rerun = changedPaths.some((p) => LOCKFILE_RE.test(p))
      ? (this.compiled()?.standards ?? []).filter((s) => s.kind === "cve").map((s) => s.id)
      : [];
    return { resync, rerun };
  }

  // ---- checks --------------------------------------------------------------

  /** Run one standard against production and act on the result. */
  async runStandard(id: string, trigger: string): Promise<CheckResult | null> {
    const standard = this.standard(id);
    if (!standard) return null;
    // Webhooks are not a durable log: if a fix session is recorded as running,
    // look at it now in case its "went idle" delivery was lost.
    const running = this.store.getLoop(id).sessionId;
    if (running) await this.onSessionEvent(running).catch((error) => console.warn(`[reconcile] ${running}: ${error instanceof Error ? error.message : error}`));
    const result = await runCheck(standard, { baseUrl: this.compiled()?.site ?? null }, this.checks);
    this.store.addMeasurement({ standardId: id, at: this.now(), ok: result.ok, trigger, summary: result.summary, data: result.error ? { error: result.error } : result.data });
    await this.handleResult(standard, result);
    return result;
  }

  async handleResult(standard: CompiledStandard, result: CheckResult): Promise<void> {
    const loop = this.store.getLoop(standard.id);
    loop.lastCheckedAt = this.now();
    loop.lastSummary = result.summary;
    if (result.error) {
      // Inconclusive (site unreachable, OSV down): record it, change nothing.
      this.store.putLoop(loop);
      return;
    }
    if (result.ok) await this.onPass(standard, loop, result);
    else await this.onBreach(standard, loop, result);
    this.store.putLoop(loop);
  }

  private async onPass(standard: CompiledStandard, loop: LoopState, result: CheckResult): Promise<void> {
    const wasFailing = loop.status === "failing";
    loop.status = "ok";
    loop.failingSince = null;
    loop.verifyPending = false;
    loop.attempts = 0;
    loop.patchOnly = false;
    if (wasFailing && loop.issueNumber !== null) {
      const issue = await this.github.getIssue(loop.issueNumber);
      await this.github.comment(loop.issueNumber, `Verified against production: **${standard.title}** holds again.\n\n${result.summary}\n\n<details><summary>Evidence</summary>\n\n${result.evidence}\n\n</details>`);
      if (issue.state === "open") await this.github.updateIssue(loop.issueNumber, { state: "closed" });
    }
  }

  private async onBreach(standard: CompiledStandard, loop: LoopState, result: CheckResult): Promise<void> {
    const firstBreach = loop.status !== "failing";
    const afterFix = loop.verifyPending;
    loop.status = "failing";
    loop.failingSince ??= this.now();
    loop.verifyPending = false;
    loop.patchOnly = standard.kind === "cve" && (result.data as { patchOnly?: boolean }).patchOnly === true;
    if (standard.onFail.action === "none") return;

    // One issue per standard: create it, or refresh its evidence in place.
    const title = `Standard failing: ${standard.title}`;
    const body = issueBody(standard, result, loop, this.now());
    let issueUrl: string;
    if (loop.issueNumber === null) {
      const issue = await this.github.createIssue({ title, body });
      loop.issueNumber = issue.number;
      issueUrl = issue.html_url;
    } else {
      const issue = await this.github.getIssue(loop.issueNumber);
      issueUrl = issue.html_url;
      await this.github.updateIssue(loop.issueNumber, { title, body, ...(issue.state === "closed" ? { state: "open" as const } : {}) });
      if (afterFix) await this.github.comment(loop.issueNumber, `Re-checked production after the fix was merged: still failing.\n\n${result.summary}`);
      else if (issue.state === "closed" || firstBreach) await this.github.comment(loop.issueNumber, `Failing again.\n\n${result.summary}`);
    }

    if (standard.onFail.action !== "pr" || !this.fixer) return;
    if (loop.prNumber !== null || loop.sessionId !== null) return; // at most one fix in flight
    if (loop.attempts >= this.config.maxAttempts) {
      if (loop.attempts === this.config.maxAttempts) {
        loop.attempts++; // say it once
        await this.github.comment(loop.issueNumber, `Stopping here: ${this.config.maxAttempts} fix attempt(s) did not resolve this. It needs a human. Close this issue and let it reopen, or fix the standard, to start again.`);
      }
      return;
    }

    const branch = fixBranch(standard.id);
    loop.branchShaAtStart = await this.github.getBranchSha(branch);
    try {
      const session = await this.fixer.start({
        repo: { ...this.repo, defaultBranch: await this.defaultBranch() },
        standard,
        site: this.compiled()?.site ?? null,
        evidence: result.evidence,
        branch,
        issueNumber: loop.issueNumber,
        issueUrl,
      });
      loop.sessionId = session.sessionId;
      loop.attempts++;
      await this.github.comment(loop.issueNumber, `Started a fix session (attempt ${loop.attempts} of ${this.config.maxAttempts}) on branch \`${branch}\`: ${session.url}`);
    } catch (error) {
      await this.github.comment(loop.issueNumber, `Could not start a fix session: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ---- agent sessions --------------------------------------------------------

  /** The Managed Agents webhook says a session went idle or terminated. */
  async onSessionEvent(sessionId: string): Promise<FixStatus | null> {
    const loop = this.store.findLoopBySession(sessionId);
    if (!loop || !this.fixer) return null; // duplicate delivery or not ours
    const standard = this.standard(loop.standardId);
    const status = await this.fixer.settle(sessionId);
    if (status.state === "running") return status;

    const branch = fixBranch(loop.standardId);
    const base = await this.defaultBranch();
    const head = await this.github.getBranchSha(branch);
    const pushed = head !== null && head !== loop.branchShaAtStart && (await this.github.aheadBy(base, branch)) > 0;
    const title = standard?.title ?? loop.standardId;
    const cost = "costUsd" in status && status.costUsd ? ` Session cost (list price): $${status.costUsd}.` : "";
    loop.sessionId = null;
    loop.branchShaAtStart = null;

    if (pushed) {
      const existing = await this.github.findOpenPull(branch);
      const pr =
        existing ??
        (await this.github.createPull({
          title: `Fix standard: ${title}`,
          head: branch,
          base,
          body: `${status.report}\n\n---\nRefs #${loop.issueNumber}. The issue closes once the fix is deployed and the standard passes against production.\n\nOpened by standards-loop for the standard **${title}**.${cost}`,
        }));
      loop.prNumber = pr.number;
      if (loop.issueNumber !== null) {
        const note = status.state === "budget" ? " The session stopped at its budget, so review with care." : "";
        await this.github.comment(loop.issueNumber, `Fix proposed in #${pr.number}.${note}${cost}`);
      }
    } else if (loop.issueNumber !== null) {
      const why =
        status.state === "budget"
          ? "The fix session hit its budget before pushing a fix."
          : status.state === "failed"
            ? "The fix session ended without pushing a fix."
            : "The fix session finished without pushing a fix.";
      await this.github.comment(loop.issueNumber, `${why}${cost}\n\nWhat the agent reported:\n\n${quote(status.report)}`);
    }
    this.store.putLoop(loop);
    return status;
  }

  // ---- pull requests & deployments -------------------------------------------

  /** A PR closed. Returns the standard to re-check now, if any. */
  async onPullRequestClosed(number: number, merged: boolean): Promise<{ recheckNow: string | null; verifyLater: string | null }> {
    const loop = this.store.findLoopByPull(number);
    if (!loop) return { recheckNow: null, verifyLater: null };
    loop.prNumber = null;
    const standard = this.standard(loop.standardId);
    if (!merged) {
      // A human rejected the fix. Do not immediately try again with the same idea.
      loop.attempts = Math.max(loop.attempts, this.config.maxAttempts);
      this.store.putLoop(loop);
      if (loop.issueNumber !== null) await this.github.comment(loop.issueNumber, `#${number} was closed without merging. No further automatic fix attempts for this breach.`);
      return { recheckNow: null, verifyLater: null };
    }
    loop.verifyPending = true;
    this.store.putLoop(loop);
    // Dependency standards are judged from the repo itself; page standards need the deploy first.
    if (standard?.kind === "cve") return { recheckNow: loop.standardId, verifyLater: null };
    return { recheckNow: null, verifyLater: loop.standardId };
  }

  /**
   * A deployment succeeded. For a PR preview: run the PR-enabled standards
   * against it and post check runs. For production: re-check anything that is
   * failing or waiting on a merged fix.
   */
  async onDeployment(event: DeploymentEvent): Promise<{ kind: "preview" | "production" | "ignored"; ran: string[] }> {
    const compiled = this.compiled();
    if (!compiled) return { kind: "ignored", ran: [] };
    const pulls = await this.github.pullsForCommit(event.sha);
    const ran: string[] = [];

    if (pulls.length > 0) {
      if (!event.url) return { kind: "ignored", ran };
      for (const standard of compiled.standards) {
        if (!standard.schedule.onPullRequest || (standard.kind !== "a11y" && standard.kind !== "latency")) continue;
        const result = await runCheck(standard, { baseUrl: event.url }, this.checks);
        this.store.addMeasurement({ standardId: standard.id, at: this.now(), ok: result.ok, trigger: `pr:${pulls[0]!.number}`, summary: result.summary, data: result.error ? { error: result.error } : result.data });
        await this.github.createCheckRun({
          name: `standards: ${standard.title}`,
          headSha: event.sha,
          conclusion: result.error ? "neutral" : result.ok ? "success" : "failure",
          title: result.summary,
          summary: `${standard.text}\n\nChecked against ${event.url}\n\n${result.evidence}`,
          detailsUrl: event.url,
        });
        ran.push(standard.id);
      }
      return { kind: "preview", ran };
    }

    const base = await this.defaultBranch();
    const production = event.ref === base || event.ref === `refs/heads/${base}` || /^prod/i.test(event.environment) || (await this.github.getBranchSha(base)) === event.sha;
    if (!production) return { kind: "ignored", ran };
    for (const standard of compiled.standards) {
      if (standard.kind !== "a11y" && standard.kind !== "latency") continue;
      const loop = this.store.getLoop(standard.id);
      if (loop.status !== "failing" && !loop.verifyPending) continue;
      await this.runStandard(standard.id, "deploy");
      ran.push(standard.id);
    }
    return { kind: "production", ran };
  }

  // ---- auto-merge (CVE patch bumps only, off by default) ---------------------

  /** Standards with an open fix PR that is eligible for auto-merge. */
  autoMergeCandidates(): string[] {
    if (!this.config.autoMergeEnabled) return [];
    return this.store
      .listLoops()
      .filter((l) => l.prNumber !== null && l.patchOnly && this.standard(l.standardId)?.onFail.autoMerge === "patch")
      .map((l) => l.standardId);
  }

  async tryAutoMerge(standardId: string): Promise<{ merged: boolean; reason: string }> {
    const loop = this.store.getLoop(standardId);
    const standard = this.standard(standardId);
    if (!this.config.autoMergeEnabled) return { merged: false, reason: "auto-merge is disabled" };
    if (!standard || standard.kind !== "cve" || standard.onFail.autoMerge !== "patch") return { merged: false, reason: "standard does not allow auto-merge" };
    if (loop.prNumber === null) return { merged: false, reason: "no open fix PR" };
    if (!loop.patchOnly) return { merged: false, reason: "not a patch-level fix" };

    const pr = await this.github.getPull(loop.prNumber);
    if (pr.state !== "open") return { merged: false, reason: "PR is not open" };
    const files = await this.github.pullFiles(pr.number);
    const stray = files.filter((f) => !LOCKFILE_RE.test(f));
    if (stray.length > 0) return { merged: false, reason: `PR touches more than dependency files: ${stray.slice(0, 3).join(", ")}` };

    // "CI is green": at least one check from something other than this app, all finished and passing.
    const runs = (await this.github.listCheckRuns(pr.head.sha)).filter((r) => !r.name.startsWith("standards: "));
    if (runs.length === 0) return { merged: false, reason: "no CI checks on the PR" };
    if (runs.some((r) => r.status !== "completed")) return { merged: false, reason: "CI still running" };
    if (runs.some((r) => !["success", "neutral", "skipped"].includes(r.conclusion ?? ""))) return { merged: false, reason: "CI is not green" };

    const merged = await this.github.mergePull(pr.number, "squash");
    if (!merged) return { merged: false, reason: "GitHub refused the merge" };
    if (loop.issueNumber !== null) await this.github.comment(loop.issueNumber, `Auto-merged #${pr.number}: patch-level dependency bump with green CI.`);
    return { merged: true, reason: "merged" };
  }

  // ---- introspection -----------------------------------------------------------

  status() {
    return {
      repo: `${this.repo.owner}/${this.repo.repo}`,
      site: this.compiled()?.site ?? null,
      compileError: this.store.getMeta<string>("compileError"),
      standards: (this.compiled()?.standards ?? []).map((s) => ({ id: s.id, title: s.title, kind: s.kind, loop: this.store.getLoop(s.id) })),
    };
  }
}

function quote(text: string): string {
  return text.slice(0, 6000).split("\n").map((l) => `> ${l}`).join("\n");
}

export function issueBody(standard: CompiledStandard, result: CheckResult, loop: LoopState, now: number): string {
  return `<!-- standards-loop:${standard.id} -->
**Standard** (from \`STANDARDS.md\`): ${standard.text}

**Status:** failing since ${new Date(loop.failingSince ?? now).toISOString()}. ${result.summary}

### Latest evidence (${new Date(now).toISOString()})

${result.evidence}

---
This issue is kept up to date by standards-loop and closes when the standard passes against production. Policy on failure: \`${standard.onFail.action}\`${standard.onFail.autoMerge === "patch" ? ", auto-merge patch releases when CI is green" : ""}.`;
}

function compileBody(compiled: CompiledStandards): string {
  const rows = compiled.standards.map((s) => {
    const what =
      s.kind === "latency"
        ? `${s.latency!.aggregate} ${s.latency!.metric.toUpperCase()} ≤ ${s.latency!.thresholdMs} ms over ${s.latency!.runs} runs (${s.latency!.profile})`
        : s.kind === "a11y"
          ? `no axe violations at ${s.a11y!.impacts.join("/")}`
          : s.kind === "cve"
            ? `no OSV advisories at ${s.cve!.minSeverity}+`
            : "judged by an agent against the rubric";
    const where = s.kind === "cve" ? "lockfile" : s.pagesFrom === "sitemap" ? "sitemap" : s.pages.join(", ") || "–";
    const when = `${s.schedule.everySeconds ? `every ${Math.round(s.schedule.everySeconds / 360) / 10}h` : "not scheduled"}${s.schedule.onPullRequest ? " + PR previews" : ""}`;
    const fail = `${s.onFail.action}${s.onFail.autoMerge === "patch" ? " + auto-merge patches" : ""}`;
    const flag = s.unresolved.length ? ` ⚠️ unresolved: ${s.unresolved.join(", ")}` : s.source === "model" ? " (interpreted by Claude)" : s.source === "inferred" ? " (inferred)" : "";
    return `| ${s.title} | ${s.kind} | ${what}${flag} | ${where} | ${when} | ${fail} |`;
  });
  return `This is how standards-loop reads \`STANDARDS.md\`. Nothing runs from a standard until this file is merged, so check that each row means what you intended. To change an interpretation, edit \`STANDARDS.md\` (explicit \`- key: value\` lines always win) and this PR updates itself.

Site: ${compiled.site ?? "_none declared_"}

| Standard | Kind | Check | Where | When | On fail |
|---|---|---|---|---|---|
${rows.join("\n")}
`;
}
