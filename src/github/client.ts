// The slice of GitHub the loop needs, bound to one repository. The engine
// only sees this interface; tests use an in-memory fake.

import { GITHUB_API, GITHUB_HEADERS } from "./app";

export interface RepoRef {
  owner: string;
  repo: string;
}

export interface Issue {
  number: number;
  state: "open" | "closed";
  html_url: string;
}

export interface PullRequest {
  number: number;
  state: "open" | "closed";
  merged: boolean;
  html_url: string;
  head: { ref: string; sha: string };
}

export interface CheckRunInput {
  name: string;
  headSha: string;
  conclusion: "success" | "failure" | "neutral";
  title: string;
  summary: string;
  detailsUrl?: string;
}

export interface CheckRunSummary {
  name: string;
  status: string;
  conclusion: string | null;
  app: string | null;
}

export interface GitHub {
  getDefaultBranch(): Promise<string>;
  /** File contents at a ref (default branch when omitted); null if missing. */
  getFile(path: string, ref?: string): Promise<{ content: string; sha: string } | null>;
  /** Head sha of a branch; null if it does not exist. */
  getBranchSha(branch: string): Promise<string | null>;
  createBranch(branch: string, fromSha: string): Promise<void>;
  /** Force a branch to a sha. */
  updateBranch(branch: string, sha: string): Promise<void>;
  putFile(input: { path: string; content: string; message: string; branch: string; sha?: string }): Promise<void>;
  /** Commits on `head` that are not on `base`. */
  aheadBy(base: string, head: string): Promise<number>;

  createIssue(input: { title: string; body: string; labels?: string[] }): Promise<Issue>;
  getIssue(number: number): Promise<Issue>;
  updateIssue(number: number, input: { title?: string; body?: string; state?: "open" | "closed" }): Promise<void>;
  comment(number: number, body: string): Promise<void>;

  createPull(input: { title: string; body: string; head: string; base: string }): Promise<PullRequest>;
  getPull(number: number): Promise<PullRequest>;
  findOpenPull(head: string): Promise<PullRequest | null>;
  /** Open pull requests whose head commit is `sha`. */
  pullsForCommit(sha: string): Promise<PullRequest[]>;
  /** Paths changed by a pull request. */
  pullFiles(number: number): Promise<string[]>;
  mergePull(number: number, method: "squash" | "merge"): Promise<boolean>;

  createCheckRun(input: CheckRunInput): Promise<void>;
  listCheckRuns(ref: string): Promise<CheckRunSummary[]>;
}

export class GitHubError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function decodeBase64Utf8(b64: string): string {
  const binary = atob(b64.replace(/\s+/g, ""));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

function encodeBase64Utf8(text: string): string {
  let binary = "";
  for (const b of new TextEncoder().encode(text)) binary += String.fromCharCode(b);
  return btoa(binary);
}

export class RestGitHub implements GitHub {
  private base: string;

  constructor(
    private ref: RepoRef,
    private token: () => Promise<string>,
    private fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {
    this.base = `${GITHUB_API}/repos/${ref.owner}/${ref.repo}`;
  }

  private async request<T>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; data: T }> {
    const response = await this.fetcher(path.startsWith("http") ? path : `${this.base}${path}`, {
      method,
      headers: {
        ...GITHUB_HEADERS,
        authorization: `Bearer ${await this.token()}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok && !okStatuses.includes(response.status)) {
      throw new GitHubError(response.status, `GitHub ${method} ${path} -> ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    const text = await response.text();
    return { status: response.status, data: (text ? JSON.parse(text) : null) as T };
  }

  async getDefaultBranch(): Promise<string> {
    return (await this.request<{ default_branch: string }>("GET", "")).data.default_branch;
  }

  async getFile(path: string, ref?: string) {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const { status, data } = await this.request<{ content?: string; sha: string; download_url?: string; encoding?: string }>(
      "GET",
      `/contents/${path.split("/").map(encodeURIComponent).join("/")}${query}`,
      undefined,
      [404],
    );
    if (status === 404 || !data || Array.isArray(data)) return null;
    if (data.encoding === "base64" && data.content) return { content: decodeBase64Utf8(data.content), sha: data.sha };
    // Files over 1 MB come back without content; fetch the blob instead.
    const blob = await this.request<{ content: string }>("GET", `/git/blobs/${data.sha}`);
    return { content: decodeBase64Utf8(blob.data.content), sha: data.sha };
  }

  async getBranchSha(branch: string) {
    const { status, data } = await this.request<{ object: { sha: string } }>("GET", `/git/ref/heads/${branch}`, undefined, [404]);
    return status === 404 ? null : data.object.sha;
  }

  async createBranch(branch: string, fromSha: string) {
    await this.request("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: fromSha });
  }

  async updateBranch(branch: string, sha: string) {
    await this.request("PATCH", `/git/refs/heads/${branch}`, { sha, force: true });
  }

  async putFile(input: { path: string; content: string; message: string; branch: string; sha?: string }) {
    await this.request("PUT", `/contents/${input.path.split("/").map(encodeURIComponent).join("/")}`, {
      message: input.message,
      content: encodeBase64Utf8(input.content),
      branch: input.branch,
      ...(input.sha ? { sha: input.sha } : {}),
    });
  }

  async aheadBy(base: string, head: string) {
    const { status, data } = await this.request<{ ahead_by: number }>(
      "GET",
      `/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      undefined,
      [404],
    );
    return status === 404 ? 0 : data.ahead_by;
  }

  async createIssue(input: { title: string; body: string; labels?: string[] }) {
    return (await this.request<Issue>("POST", "/issues", input)).data;
  }

  async getIssue(number: number) {
    return (await this.request<Issue>("GET", `/issues/${number}`)).data;
  }

  async updateIssue(number: number, input: { title?: string; body?: string; state?: "open" | "closed" }) {
    await this.request("PATCH", `/issues/${number}`, input);
  }

  async comment(number: number, body: string) {
    await this.request("POST", `/issues/${number}/comments`, { body });
  }

  async createPull(input: { title: string; body: string; head: string; base: string }) {
    return (await this.request<PullRequest>("POST", "/pulls", input)).data;
  }

  async getPull(number: number) {
    return (await this.request<PullRequest>("GET", `/pulls/${number}`)).data;
  }

  async findOpenPull(head: string) {
    const { data } = await this.request<PullRequest[]>("GET", `/pulls?state=open&head=${encodeURIComponent(`${this.ref.owner}:${head}`)}`);
    return data[0] ?? null;
  }

  async pullsForCommit(sha: string) {
    const { status, data } = await this.request<PullRequest[]>("GET", `/commits/${sha}/pulls`, undefined, [404, 422]);
    if (status !== 200) return [];
    return data.filter((p) => p.state === "open" && p.head.sha === sha);
  }

  async pullFiles(number: number) {
    const { data } = await this.request<Array<{ filename: string }>>("GET", `/pulls/${number}/files?per_page=100`);
    return data.map((f) => f.filename);
  }

  async mergePull(number: number, method: "squash" | "merge") {
    const { status } = await this.request("PUT", `/pulls/${number}/merge`, { merge_method: method }, [405, 409]);
    return status === 200;
  }

  async createCheckRun(input: CheckRunInput) {
    await this.request("POST", "/check-runs", {
      name: input.name,
      head_sha: input.headSha,
      status: "completed",
      conclusion: input.conclusion,
      details_url: input.detailsUrl,
      output: { title: input.title.slice(0, 250), summary: input.summary.slice(0, 65_000) },
    });
  }

  async listCheckRuns(ref: string) {
    const { data } = await this.request<{ check_runs: Array<{ name: string; status: string; conclusion: string | null; app?: { slug?: string } | null }> }>(
      "GET",
      `/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`,
    );
    return data.check_runs.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion, app: c.app?.slug ?? null }));
  }
}
