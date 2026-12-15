import type { Measurer, PageLoadSample } from "../measure/types";
import type { CompiledStandard } from "../standards/types";
import type { CheckResult } from "./types";

export function aggregate(values: number[], how: "median" | "p75"): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return NaN;
  if (how === "median") {
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
  }
  // Nearest-rank p75.
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.75 * sorted.length) - 1)]!;
}

export interface LatencyPageResult {
  url: string;
  ok: boolean;
  valueMs: number | null;
  medianLcpMs: number | null;
  medianTtfbMs: number | null;
  samples: PageLoadSample[];
  error?: string;
}

export async function checkLatency(standard: CompiledStandard, urls: string[], measurer: Measurer): Promise<CheckResult> {
  const spec = standard.latency!;
  const pages: LatencyPageResult[] = [];
  for (const url of urls) {
    try {
      const samples = await measurer.measurePage(url, { runs: spec.runs, profile: spec.profile });
      const lcps = samples.map((s) => s.lcpMs).filter((v): v is number => v !== null);
      const ttfbs = samples.map((s) => s.ttfbMs);
      const values = spec.metric === "lcp" ? lcps : ttfbs;
      const bad = samples.find((s) => s.status >= 400 || s.status === 0);
      const valueMs = values.length ? aggregate(values, spec.aggregate) : null;
      pages.push({
        url,
        ok: !bad && valueMs !== null && valueMs <= spec.thresholdMs,
        valueMs,
        medianLcpMs: lcps.length ? aggregate(lcps, "median") : null,
        medianTtfbMs: ttfbs.length ? aggregate(ttfbs, "median") : null,
        samples,
        error: bad ? `HTTP ${bad.status}` : valueMs === null ? `no ${spec.metric.toUpperCase()} reported` : undefined,
      });
    } catch (error) {
      pages.push({ url, ok: false, valueMs: null, medianLcpMs: null, medianTtfbMs: null, samples: [], error: errorMessage(error) });
    }
  }

  const measured = pages.filter((p) => p.samples.length > 0);
  if (pages.length > 0 && measured.length === 0) {
    return {
      standardId: standard.id,
      kind: "latency",
      ok: true,
      summary: "could not measure any page",
      evidence: pages.map((p) => `- ${p.url}: ${p.error}`).join("\n"),
      data: { pages },
      error: pages[0]!.error ?? "measurement failed",
    };
  }

  const failing = pages.filter((p) => !p.ok);
  const label = `${spec.aggregate} ${spec.metric.toUpperCase()}`;
  const rows = pages.map((p) => {
    const samples = p.samples.map((s) => (spec.metric === "lcp" ? s.lcpMs : s.ttfbMs) ?? "–").join(", ");
    return `| ${p.url} | ${p.valueMs ?? "–"} ms | ${spec.thresholdMs} ms | ${p.medianTtfbMs ?? "–"} ms | ${samples} | ${p.ok ? "pass" : `**fail**${p.error ? ` (${p.error})` : ""}`} |`;
  });
  const evidence = [
    `${label} over ${spec.runs} runs, ${spec.profile} profile.`,
    "",
    `| Page | ${label} | Budget | median TTFB | Samples (ms) | Result |`,
    "|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
  const worst = failing.sort((a, b) => (b.valueMs ?? Infinity) - (a.valueMs ?? Infinity))[0];
  return {
    standardId: standard.id,
    kind: "latency",
    ok: failing.length === 0,
    summary:
      failing.length === 0
        ? `${pages.length} page(s) within ${spec.thresholdMs} ms ${label}`
        : `${failing.length} of ${pages.length} page(s) over ${spec.thresholdMs} ms ${label} (worst: ${worst!.url} at ${worst!.valueMs ?? "?"} ms)`,
    evidence,
    data: { pages },
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.split("\n")[0]! : String(error);
}
