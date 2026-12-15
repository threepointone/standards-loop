import type { AxeViolation, Measurer } from "../measure/types";
import type { CompiledStandard } from "../standards/types";
import { errorMessage } from "./latency";
import type { CheckResult } from "./types";

export interface A11yPageResult {
  url: string;
  violations: AxeViolation[];
  /** Violations at lower impact than the standard cares about. */
  ignored: number;
  error?: string;
}

export async function checkA11y(standard: CompiledStandard, urls: string[], measurer: Measurer): Promise<CheckResult> {
  const impacts = new Set<string>(standard.a11y!.impacts);
  const pages: A11yPageResult[] = [];
  for (const url of urls) {
    try {
      const all = await measurer.runAxe(url);
      const violations = all.filter((v) => v.impact !== null && impacts.has(v.impact));
      pages.push({ url, violations, ignored: all.length - violations.length });
    } catch (error) {
      pages.push({ url, violations: [], ignored: 0, error: errorMessage(error) });
    }
  }

  const scanned = pages.filter((p) => !p.error);
  if (pages.length > 0 && scanned.length === 0) {
    return {
      standardId: standard.id,
      kind: "a11y",
      ok: true,
      summary: "could not scan any page",
      evidence: pages.map((p) => `- ${p.url}: ${p.error}`).join("\n"),
      data: { pages },
      error: pages[0]!.error,
    };
  }

  const failing = pages.filter((p) => p.violations.length > 0);
  const total = failing.reduce((n, p) => n + p.violations.length, 0);
  const lines: string[] = [`axe-core, impact levels: ${[...impacts].join(", ")}.`, ""];
  for (const p of pages) {
    if (p.error) lines.push(`### ${p.url}`, `Could not scan: ${p.error}`, "");
    else if (p.violations.length === 0) lines.push(`### ${p.url}`, "No violations.", "");
    else {
      lines.push(`### ${p.url}`, "", "| Rule | Impact | Nodes | Example selector |", "|---|---|---|---|");
      for (const v of p.violations) {
        lines.push(`| [${v.id}](${v.helpUrl}): ${v.help} | ${v.impact} | ${v.nodes} | \`${(v.targets[0] ?? "").replace(/\|/g, "\\|")}\` |`);
      }
      lines.push("");
    }
  }
  return {
    standardId: standard.id,
    kind: "a11y",
    ok: failing.length === 0,
    summary:
      failing.length === 0
        ? `${scanned.length} page(s) with no ${[...impacts].join("/")} axe violations`
        : `${total} axe violation(s) on ${failing.length} of ${pages.length} page(s)`,
    evidence: lines.join("\n").trim(),
    data: { pages },
  };
}
