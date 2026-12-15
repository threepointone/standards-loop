import type { RepoAgent } from "./repo-agent";

/** Secrets, set with `wrangler secret put` (see DEPLOY.md). All optional so a half-configured deploy fails softly. */
export interface Secrets {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_WEBHOOK_SIGNING_KEY?: string;
  FIX_AGENT_ID?: string;
  FIX_ENVIRONMENT_ID?: string;
  /** Optional: enables the /admin routes (manual runs, status). */
  ADMIN_TOKEN?: string;
}

/** Bindings and vars come from wrangler.jsonc via `wrangler types`. */
export type AppEnv = Omit<Cloudflare.Env, "RepoAgent"> & { RepoAgent: DurableObjectNamespace<RepoAgent> } & Secrets;

export function repoKey(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}
