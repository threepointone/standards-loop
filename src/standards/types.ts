export type Kind = "latency" | "a11y" | "cve" | "agent";
export type Severity = "low" | "moderate" | "high" | "critical";
export type AxeImpact = "minor" | "moderate" | "serious" | "critical";

export interface OnFail {
  /** What to do when the standard is breached. `pr` implies an issue too. */
  action: "pr" | "issue" | "none";
  /** CVE fixes only: merge the fix PR automatically when CI is green. Default off. */
  autoMerge: "none" | "patch";
}

export interface CompiledStandard {
  /** Stable slug derived from the heading; used for branch names and state keys. */
  id: string;
  title: string;
  /** The plain-English sentence(s). Becomes the agent's rubric. */
  text: string;
  kind: Kind;
  /** Paths (resolved against `site`) or absolute URLs. Empty when `pagesFrom` is `sitemap`. */
  pages: string[];
  pagesFrom: "list" | "sitemap";
  schedule: {
    /** Seconds between scheduled runs; null means "never on a schedule". */
    everySeconds: number | null;
    /** Also run against PR preview deployments. */
    onPullRequest: boolean;
  };
  onFail: OnFail;
  latency?: {
    metric: "lcp" | "ttfb";
    thresholdMs: number;
    runs: number;
    aggregate: "median" | "p75";
    profile: "mobile" | "desktop";
  };
  a11y?: { impacts: AxeImpact[] };
  cve?: { feed: "osv"; minSeverity: Severity };
  agent?: { rubric: string };
  /** Field names the deterministic parser had to guess or could not resolve. */
  unresolved: string[];
  /** Which path produced the final spec. */
  source: "explicit" | "inferred" | "model";
}

export interface CompiledStandards {
  version: 1;
  site: string | null;
  standards: CompiledStandard[];
}

export const COMPILED_PATH = ".standards/compiled.json";
export const STANDARDS_PATH = "STANDARDS.md";
