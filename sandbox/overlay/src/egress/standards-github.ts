// standards-loop overlay: GitHub credentials are added to the agent's git
// traffic here, outside the sandbox, so the agent never holds a token.
//
// For requests to github.com/<owner>/<repo> (git over https) and
// api.github.com/repos/<owner>/<repo>, the standards-loop app Worker is asked
// (over the STANDARDS_APP service binding) for an installation token for that
// one repository. The app only returns one while it has a fix session running
// for that repo; otherwise the request goes out unchanged.

interface StandardsApp {
  mintRepoToken(owner: string, repo: string): Promise<string | null>;
}

export function githubRepoOf(url: URL): { owner: string; repo: string } | null {
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean);
  let owner: string | undefined;
  let repo: string | undefined;
  if (host === "github.com") [owner, repo] = parts;
  else if (host === "api.github.com" && parts[0] === "repos") [, owner, repo] = parts;
  if (!owner || !repo) return null;
  return { owner, repo: repo.replace(/\.git$/, "") };
}

export async function withGitHubToken(request: Request, env: unknown): Promise<Request> {
  const app = (env as { STANDARDS_APP?: StandardsApp }).STANDARDS_APP;
  if (!app) return request;
  const url = new URL(request.url);
  const target = githubRepoOf(url);
  if (!target) return request;
  let token: string | null = null;
  try {
    token = await app.mintRepoToken(target.owner, target.repo);
  } catch (error) {
    console.warn(`[standards-github] token request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!token) return request;
  const headers = new Headers(request.headers);
  headers.set(
    "authorization",
    // git over https authenticates installation tokens as basic auth with the user `x-access-token`.
    url.hostname.toLowerCase() === "github.com" ? `Basic ${btoa(`x-access-token:${token}`)}` : `Bearer ${token}`,
  );
  return new Request(request, { headers });
}
