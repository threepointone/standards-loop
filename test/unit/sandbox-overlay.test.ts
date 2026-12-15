import { describe, expect, it } from "vitest";
import { githubRepoOf, withGitHubToken } from "../../sandbox/overlay/src/egress/standards-github";

describe("sandbox egress: GitHub token injection", () => {
  it("recognises repo URLs on github.com and api.github.com only", () => {
    expect(githubRepoOf(new URL("https://github.com/acme/site.git/info/refs?service=git-upload-pack"))).toEqual({ owner: "acme", repo: "site" });
    expect(githubRepoOf(new URL("https://github.com/acme/site/git-receive-pack"))).toEqual({ owner: "acme", repo: "site" });
    expect(githubRepoOf(new URL("https://api.github.com/repos/acme/site/pulls"))).toEqual({ owner: "acme", repo: "site" });
    expect(githubRepoOf(new URL("https://api.github.com/user"))).toBeNull();
    expect(githubRepoOf(new URL("https://github.com/acme"))).toBeNull();
    expect(githubRepoOf(new URL("https://evil.example/acme/site.git"))).toBeNull();
    expect(githubRepoOf(new URL("https://github.com.evil.example/acme/site.git"))).toBeNull();
  });

  it("adds basic auth for git and bearer auth for the API, asking the app for that repo only", async () => {
    const asked: string[] = [];
    const env = { STANDARDS_APP: { mintRepoToken: async (owner: string, repo: string) => (asked.push(`${owner}/${repo}`), "ghs_fake") } };
    const git = await withGitHubToken(new Request("https://github.com/acme/site.git/info/refs?service=git-receive-pack", { headers: { "user-agent": "git/2.45" } }), env);
    expect(git.headers.get("authorization")).toBe(`Basic ${btoa("x-access-token:ghs_fake")}`);
    expect(git.headers.get("user-agent")).toBe("git/2.45");
    expect(git.url).toBe("https://github.com/acme/site.git/info/refs?service=git-receive-pack");
    const api = await withGitHubToken(new Request("https://api.github.com/repos/acme/site/branches"), env);
    expect(api.headers.get("authorization")).toBe("Bearer ghs_fake");
    expect(asked).toEqual(["acme/site", "acme/site"]);
  });

  it("passes requests through untouched when there is no token, no binding, or the host is not GitHub", async () => {
    const none = { STANDARDS_APP: { mintRepoToken: async () => null } };
    const failing = { STANDARDS_APP: { mintRepoToken: async () => Promise.reject(new Error("rpc down")) } };
    const request = new Request("https://github.com/someone/else.git/info/refs");
    expect(await withGitHubToken(request, none)).toBe(request);
    expect(await withGitHubToken(request, failing)).toBe(request);
    expect(await withGitHubToken(request, {})).toBe(request);
    const npm = new Request("https://registry.npmjs.org/lodash");
    let called = false;
    expect(await withGitHubToken(npm, { STANDARDS_APP: { mintRepoToken: async () => ((called = true), "ghs_fake") } })).toBe(npm);
    expect(called).toBe(false);
  });
});
