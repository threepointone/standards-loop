import type { Kind } from "../standards/types";

export interface CheckResult {
  standardId: string;
  kind: Kind;
  /** true = the standard holds. */
  ok: boolean;
  /** One line, for issue titles, check runs and logs. */
  summary: string;
  /** Markdown evidence for the issue body and the fixing agent. */
  evidence: string;
  /** Machine-readable detail, stored in measurement history. */
  data: unknown;
  /** Set when the check could not run (site down, lockfile missing). Not treated as a breach. */
  error?: string;
}
