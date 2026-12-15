// An in-memory GitHub: files per branch, issues, pulls, check runs.

import type { CheckRunInput, CheckRunSummary, GitHub, Issue, PullRequest } from "../../src/github/client";

interface FakeIssue extends Issue {
  title: string;
  body: string;
  comments: string[];
}
interface FakePull extends PullRequest {
  title: string;
  body: string;
  base: string;
  files: string[];
}

export class FakeGitHub implements GitHub {
  defaultBranch = "main";
  branches = new Map<string, { sha: string; files: Map<string, string> }>();
  issues: FakeIssue[] = [];
  pulls: FakePull[] = [];
  checkRuns: CheckRunInput[] = [];
  ci = new Map<string, CheckRunSummary[]>();
  log: string[] = [];
  private n = 0;

  constructor(files: Record<string, string> = {}) {
    this.branches.set("main", { sha: this.sha(), files: new Map(Object.entries(files)) });
  }

  private sha() {
    return `sha${++this.n}`;
  }

  /** Simulate a push to a branch (by a human or the fix agent). */
  push(branch: string, files: Record<string, string | null>) {
    const from = this.branches.get(branch) ?? { sha: "", files: new Map(this.branches.get("main")!.files) };
    for (const [path, content] of Object.entries(files)) content === null ? from.files.delete(path) : from.files.set(path, content);
    this.branches.set(branch, { sha: this.sha(), files: from.files });
  }

  /** Merge a pull request the way GitHub would. */
  merge(number: number) {
    const pr = this.pulls.find((p) => p.number === number)!;
    const head = this.branches.get(pr.head.ref)!;
    this.branches.set(pr.base, { sha: this.sha(), files: new Map(head.files) });
    pr.state = "closed";
    pr.merged = true;
  }

  async getDefaultBranch() {
    return this.defaultBranch;
  }
  async getFile(path: string, ref = this.defaultBranch) {
    const content = this.branches.get(ref)?.files.get(path);
    return content === undefined ? null : { content, sha: `blob:${content.length}` };
  }
  async getBranchSha(branch: string) {
    return this.branches.get(branch)?.sha ?? null;
  }
  async createBranch(branch: string, fromSha: string) {
    const from = [...this.branches.values()].find((b) => b.sha === fromSha)!;
    this.branches.set(branch, { sha: fromSha, files: new Map(from.files) });
    this.log.push(`createBranch ${branch}`);
  }
  async updateBranch(branch: string, sha: string) {
    const from = [...this.branches.entries()].find(([name, b]) => b.sha === sha && name !== branch)![1];
    this.branches.set(branch, { sha, files: new Map(from.files) });
    this.log.push(`updateBranch ${branch}`);
  }
  async putFile(input: { path: string; content: string; message: string; branch: string }) {
    this.push(input.branch, { [input.path]: input.content });
    this.log.push(`putFile ${input.branch}:${input.path}`);
  }
  async aheadBy(base: string, head: string) {
    const b = this.branches.get(base)!, h = this.branches.get(head);
    if (!h) return 0;
    return b.sha === h.sha || JSON.stringify([...b.files]) === JSON.stringify([...h.files]) ? 0 : 1;
  }

  async createIssue(input: { title: string; body: string }) {
    const issue: FakeIssue = { number: 100 + this.issues.length + this.pulls.length, state: "open", html_url: "", comments: [], ...input };
    issue.html_url = `https://github.test/acme/site/issues/${issue.number}`;
    this.issues.push(issue);
    this.log.push(`createIssue #${issue.number}`);
    return issue;
  }
  issue(number: number) {
    return this.issues.find((i) => i.number === number)!;
  }
  async getIssue(number: number) {
    return { ...this.issue(number) };
  }
  async updateIssue(number: number, input: { title?: string; body?: string; state?: "open" | "closed" }) {
    Object.assign(this.issue(number), input);
    if (input.state) this.log.push(`${input.state === "open" ? "reopen" : "close"}Issue #${number}`);
  }
  async comment(number: number, body: string) {
    (this.issues.find((i) => i.number === number) ?? { comments: [] as string[] }).comments.push(body);
    this.log.push(`comment #${number}`);
  }

  async createPull(input: { title: string; body: string; head: string; base: string }) {
    const head = this.branches.get(input.head)!;
    const base = this.branches.get(input.base)!;
    const files = [...head.files].filter(([p, c]) => base.files.get(p) !== c).map(([p]) => p);
    const pr: FakePull = { number: 100 + this.issues.length + this.pulls.length, state: "open", merged: false, html_url: "", title: input.title, body: input.body, base: input.base, head: { ref: input.head, sha: head.sha }, files };
    this.pulls.push(pr);
    this.log.push(`createPull #${pr.number} ${input.head}`);
    return pr;
  }
  async getPull(number: number) {
    return { ...this.pulls.find((p) => p.number === number)! };
  }
  async findOpenPull(head: string) {
    return this.pulls.find((p) => p.state === "open" && p.head.ref === head) ?? null;
  }
  async pullsForCommit(sha: string) {
    return this.pulls.filter((p) => p.state === "open" && p.head.sha === sha);
  }
  async pullFiles(number: number) {
    return this.pulls.find((p) => p.number === number)!.files;
  }
  async mergePull(number: number) {
    this.merge(number);
    this.log.push(`mergePull #${number}`);
    return true;
  }
  async createCheckRun(input: CheckRunInput) {
    this.checkRuns.push(input);
  }
  async listCheckRuns(ref: string) {
    return this.ci.get(ref) ?? [];
  }
}
