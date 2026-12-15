import type { CompiledStandard } from "../standards/types";

export interface FixRequest {
  repo: { owner: string; repo: string; defaultBranch: string };
  standard: CompiledStandard;
  /** Site the standard is measured against (production). */
  site: string | null;
  /** Markdown evidence from the failing check. */
  evidence: string;
  /** Branch the agent must push: `standards/<slug>`. */
  branch: string;
  issueNumber: number;
  issueUrl: string;
}

export function fixBranch(standardId: string): string {
  return `standards/${standardId}`;
}

/** Where the repo lives inside the sandbox. */
export const WORKDIR = "/workspace/repo";

// `measure_page` and `run_axe` run in a browser outside the sandbox, so they
// can only reach public URLs: production, or a preview deployment.
const TOOLS_NOTE =
  "These tools load public URLs from outside your sandbox, so they cannot see a server on your localhost. Use them on production to reproduce the problem, and on a preview URL if this repo publishes one for your branch.";

function measureHint(standard: CompiledStandard): string {
  switch (standard.kind) {
    case "latency":
      return `Verify. Reproduce the baseline with the \`measure_page\` tool (it returns LCP and TTFB samples). ${TOOLS_NOTE} Before pushing, also check your change locally as far as you can: run the site locally and time it (for example \`curl -w '%{time_starttransfer}'\`). The budget is ${standard.latency!.thresholdMs} ms ${standard.latency!.aggregate} ${standard.latency!.metric.toUpperCase()}.`;
    case "a11y":
      return `Verify. Reproduce the violations with the \`run_axe\` tool (it returns axe-core results). ${TOOLS_NOTE} Before pushing, also check your change locally as far as you can: confirm in the markup and styles that each reported rule can no longer fire. Impact levels that count: ${standard.a11y!.impacts.join(", ")}.`;
    case "cve":
      return `Verify by confirming the lockfile no longer resolves any affected version (\`npm ls <package>\`, \`npm audit\`). Prefer the smallest version bump that clears the advisory, and regenerate the lockfile with the package manager instead of editing it by hand.`;
    case "agent":
      return "Verify each rubric criterion yourself and say how you verified it.";
  }
}

/** The task description the agent works toward (the `description` of `user.define_outcome`). */
export function buildDescription(req: FixRequest, mode: "self_hosted" | "cloud"): string {
  const { owner, repo, defaultBranch } = req.repo;
  const checkout =
    mode === "cloud"
      ? `The repository is already checked out at ${WORKDIR} on \`${defaultBranch}\`.`
      : `Clone the repository yourself: \`git clone https://github.com/${owner}/${repo}.git ${WORKDIR}\`. Use the plain https URL with no credentials; authentication is added outside the sandbox, so never ask for or look for a token.`;
  return `A standard in ${owner}/${repo}'s STANDARDS.md is failing in production. Fix it and push a branch. Do not open a pull request; that happens after you finish.

## The standard: ${req.standard.title}

${req.standard.text}

## Evidence from the failing check${req.site ? ` (${req.site})` : ""}

${req.evidence}

## What to do

1. ${checkout}
2. Create the branch \`${req.branch}\` from \`${defaultBranch}\`.
3. Find the cause and make the smallest change that makes the standard hold. Do not weaken, delete or edit STANDARDS.md or .standards/compiled.json, and do not special-case the checker.
4. Install dependencies and run the project's tests and type checks if it has any. They must pass.
5. ${measureHint(req.standard)}
6. Commit with a clear message and push: \`git push -u origin ${req.branch}\` (force-push is fine if the branch already exists from an earlier attempt).
7. Finish with a short report: the cause, what you changed, how you verified it (with numbers where you have them), and anything a reviewer should look at. If you could not fix it, say exactly what blocked you and do not push a partial change.

Tracking issue: ${req.issueUrl}`;
}

/** The grader's rubric: the compiled standard plus "tests pass" and hygiene. */
export function buildRubric(req: FixRequest): string {
  const s = req.standard;
  const criterion =
    s.kind === "latency"
      ? `Every listed page (${s.pages.join(", ") || "from the sitemap"}) has ${s.latency!.aggregate} ${s.latency!.metric.toUpperCase()} at or under ${s.latency!.thresholdMs} ms once this change is deployed. Evidence: a \`measure_page\` result against a preview of the branch if one exists; otherwise a local timing of the changed page plus a concrete explanation of why the cause of the slowness is gone.`
      : s.kind === "a11y"
        ? `axe-core reports zero violations at impact ${s.a11y!.impacts.join(" or ")} on the pages named in the evidence once this change is deployed. Evidence: a \`run_axe\` result against a preview of the branch if one exists; otherwise, for every violation in the evidence, the specific markup or style change that resolves it.`
        : s.kind === "cve"
          ? `The lockfile no longer contains any package version named in the evidence at severity ${s.cve!.minSeverity} or above; package.json and the lockfile agree.`
          : s.agent!.rubric;
  return `# Fix rubric: ${s.title}

- ${criterion}
- The standard as written still holds in spirit: "${s.text}"
- The project's existing tests and type checks pass after the change (or the report states the project has none).
- The change is pushed to the branch \`${req.branch}\` of ${req.repo.owner}/${req.repo.repo}, based on \`${req.repo.defaultBranch}\`.
- The diff is minimal and on-topic: no unrelated refactors, no edits to STANDARDS.md or .standards/compiled.json, no disabling of checks.
- The final message reports the cause, the change, and how it was verified.
`;
}
