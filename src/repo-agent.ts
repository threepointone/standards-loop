// One Durable Object per installed repository, on the Cloudflare Agents SDK.
// It owns the repo's compiled standards, schedules, measurement history and
// open loops (SQLite), and runs every check and state transition from an
// alarm so webhooks return immediately.

import Anthropic from "@anthropic-ai/sdk";
import { Agent } from "agents";
import type { AppEnv } from "./env";
import { ManagedAgentsFixer, type Fixer } from "./fix/fixer";
import { GitHubApp } from "./github/app";
import { RestGitHub } from "./github/client";
import { LoopEngine, type DeploymentEvent } from "./loop/engine";
import { SqlStore, type SqlTag } from "./loop/store";
import axeSource from "./measure/axe.min.txt";
import { createCloudflareMeasurer } from "./measure/cloudflare";
import type { Measurer } from "./measure/types";
import { ClaudeGapFiller, compileStandards } from "./standards/compile";
import type { CompiledStandard } from "./standards/types";

export interface RepoInfo {
  owner: string;
  repo: string;
  installationId: number;
}

export type Task =
  | { type: "bootstrap" }
  | { type: "push"; paths: string[] }
  | { type: "run"; id: string; trigger: string }
  | { type: "session"; sessionId: string }
  | { type: "pull_closed"; number: number; merged: boolean }
  | { type: "deployment"; event: DeploymentEvent };

const VERIFY_FALLBACK_SECONDS = 15 * 60;

export class RepoAgent extends Agent<AppEnv> {
  private _store: SqlStore | null = null;
  private _app: GitHubApp | null = null;

  private get store(): SqlStore {
    this._store ??= new SqlStore(((strings: TemplateStringsArray, ...values: (string | number | boolean | null)[]) => this.sql(strings, ...values)) as SqlTag);
    return this._store;
  }

  private get app(): GitHubApp {
    if (!this.env.GITHUB_APP_ID || !this.env.GITHUB_APP_PRIVATE_KEY) throw new Error("GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY are not set");
    this._app ??= new GitHubApp(this.env.GITHUB_APP_ID, this.env.GITHUB_APP_PRIVATE_KEY);
    return this._app;
  }

  private info(): RepoInfo {
    const info = this.store.getMeta<RepoInfo>("repo");
    if (!info) throw new Error("repo agent is not initialised");
    return info;
  }

  private fixer(info: RepoInfo, measurer: () => Measurer): Fixer | null {
    const { ANTHROPIC_API_KEY, FIX_AGENT_ID, FIX_ENVIRONMENT_ID } = this.env;
    if (!ANTHROPIC_API_KEY || !FIX_AGENT_ID || !FIX_ENVIRONMENT_ID) return null;
    const cloud = this.env.FIX_MODE === "cloud";
    return new ManagedAgentsFixer(new Anthropic({ apiKey: ANTHROPIC_API_KEY }), {
      mode: cloud ? "cloud" : "self_hosted",
      agentId: FIX_AGENT_ID,
      environmentId: FIX_ENVIRONMENT_ID,
      budgetCents: Number(this.env.FIX_BUDGET_CENTS) || 10_000,
      workspace: this.env.ANTHROPIC_WORKSPACE,
      // cloud: the repo is mounted with a token scoped to this one repo; Anthropic's git proxy holds it.
      repoToken: cloud ? () => this.app.installationToken(info.installationId, { repositories: [info.repo], permissions: { contents: "write" } }) : undefined,
      // cloud: this Worker answers measure_page / run_axe. self_hosted: the sandbox does (via RPC).
      measurer: cloud ? measurer : undefined,
    });
  }

  /** Build the engine for one unit of work; `done()` releases the browser. */
  private open(): { engine: LoopEngine; done: () => Promise<void> } {
    const info = this.info();
    let measurer: Measurer | null = null;
    const getMeasurer = () => (measurer ??= createCloudflareMeasurer(this.env.BROWSER, axeSource));
    const github = new RestGitHub(info, () => this.app.installationToken(info.installationId));
    const filler = this.env.ANTHROPIC_API_KEY
      ? new ClaudeGapFiller(new Anthropic({ apiKey: this.env.ANTHROPIC_API_KEY }), this.env.COMPILE_MODEL || "claude-haiku-5-5")
      : undefined;
    const engine = new LoopEngine({
      repo: info,
      store: this.store,
      github,
      fixer: this.fixer(info, getMeasurer),
      checks: {
        measurer: getMeasurer,
        readFile: async (path) => (await github.getFile(path))?.content ?? null,
      },
      compile: (markdown) => compileStandards(markdown, filler),
      config: {
        maxAttempts: Number(this.env.MAX_FIX_ATTEMPTS) || 2,
        autoMergeEnabled: this.env.AUTO_MERGE_ENABLED === "true",
      },
    });
    return {
      engine,
      done: async () => {
        await measurer?.close?.().catch(() => {});
      },
    };
  }

  // ---- called by the Worker (RPC) ------------------------------------------

  async init(info: RepoInfo): Promise<void> {
    this.store.setMeta("repo", info);
    await this.enqueue({ type: "bootstrap" });
  }

  async uninstall(): Promise<void> {
    for (const s of await this.listSchedules()) await this.cancelSchedule(s.id);
    this.store.setMeta("repo", null);
    this.store.setMeta("compiled", null);
  }

  isInitialised(): boolean {
    return this.store.getMeta<RepoInfo>("repo") !== null;
  }

  /** Defer work to an alarm so the webhook that triggered it can return at once. */
  async enqueue(task: Task): Promise<void> {
    await this.schedule(1, "task", task);
  }

  getStatus() {
    const { engine } = this.open();
    return engine.status();
  }

  /**
   * Token for the fix agent's git traffic, minted only while a fix session is
   * running for this repo, scoped to this repo and to `contents: write`.
   * The sandbox's egress layer calls this; the agent never sees the token.
   */
  async mintFixToken(): Promise<string | null> {
    const info = this.store.getMeta<RepoInfo>("repo");
    if (!info) return null;
    if (!this.store.listLoops().some((l) => l.sessionId !== null)) return null;
    return this.app.installationToken(info.installationId, { repositories: [info.repo], permissions: { contents: "write" } });
  }

  // ---- alarms -------------------------------------------------------------------

  async task(task: Task): Promise<void> {
    const { engine, done } = this.open();
    try {
      switch (task.type) {
        case "bootstrap": {
          const synced = await engine.bootstrap();
          await this.reschedule(synced.standards, true);
          break;
        }
        case "push": {
          const { resync, rerun } = await engine.onPush(task.paths);
          if (resync?.changed) await this.reschedule(resync.standards, true);
          for (const id of rerun) await engine.runStandard(id, "push");
          break;
        }
        case "run":
          await engine.runStandard(task.id, task.trigger);
          break;
        case "session":
          await engine.onSessionEvent(task.sessionId);
          break;
        case "pull_closed": {
          const { recheckNow, verifyLater } = await engine.onPullRequestClosed(task.number, task.merged);
          if (recheckNow) await engine.runStandard(recheckNow, "merge");
          // Normally the production deployment_status event triggers verification; this is the fallback.
          if (verifyLater) await this.schedule(VERIFY_FALLBACK_SECONDS, "task", { type: "run", id: verifyLater, trigger: "post-merge" } satisfies Task);
          break;
        }
        case "deployment":
          await engine.onDeployment(task.event);
          break;
      }
    } finally {
      await done();
    }
  }

  async runScheduled(payload: { id: string }): Promise<void> {
    await this.task({ type: "run", id: payload.id, trigger: "schedule" });
  }

  async autoMergeTick(): Promise<void> {
    const { engine, done } = this.open();
    try {
      for (const id of engine.autoMergeCandidates()) {
        const result = await engine.tryAutoMerge(id);
        if (result.merged) console.log(`[auto-merge] ${id}: merged`);
      }
    } finally {
      await done();
    }
  }

  /** Replace this repo's recurring check schedules with the ones in the compiled standards. */
  private async reschedule(standards: CompiledStandard[], runNow: boolean): Promise<void> {
    for (const s of await this.listSchedules()) {
      if (s.callback === "runScheduled" || s.callback === "autoMergeTick") await this.cancelSchedule(s.id);
    }
    let delay = 5;
    for (const standard of standards) {
      if (standard.schedule.everySeconds) await this.scheduleEvery(standard.schedule.everySeconds, "runScheduled", { id: standard.id });
      if (runNow) {
        // Stagger first runs so they do not all hold a browser at once.
        await this.schedule(delay, "task", { type: "run", id: standard.id, trigger: "sync" } satisfies Task);
        delay += 30;
      }
    }
    if (this.env.AUTO_MERGE_ENABLED === "true" && standards.some((s) => s.onFail.autoMerge === "patch")) {
      await this.scheduleEvery(300, "autoMergeTick");
    }
  }
}
