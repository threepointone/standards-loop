// The "compile" step: STANDARDS.md -> strict specs.
//
// The deterministic parser always runs first. A model is asked only about
// standards the parser could not fully resolve, and its answer never
// overrides a value the author wrote explicitly.

import type Anthropic from "@anthropic-ai/sdk";
import { parseRaw, parseStandards } from "./parse";
import type { AxeImpact, CompiledStandard, CompiledStandards, Kind, Severity } from "./types";

export interface GapFill {
  id: string;
  kind: Kind;
  /** Latency threshold in milliseconds, or null when not applicable. */
  threshold_ms: number | null;
  metric: "lcp" | "ttfb" | null;
  impacts: AxeImpact[] | null;
  min_severity: Severity | null;
  /** For kind=agent: explicit, independently checkable criteria. */
  rubric: string | null;
}

export interface GapFiller {
  fill(markdown: string, gaps: CompiledStandard[]): Promise<GapFill[]>;
}

export async function compileStandards(markdown: string, filler?: GapFiller): Promise<CompiledStandards> {
  const compiled = parseStandards(markdown);
  const gaps = compiled.standards.filter((s) => s.unresolved.length > 0);
  if (gaps.length === 0 || !filler) return compiled;

  let fills: GapFill[];
  try {
    fills = await filler.fill(markdown, gaps);
  } catch (error) {
    // The model is optional: keep the deterministic result and leave the gaps visible.
    console.warn(`[compile] gap fill failed: ${error instanceof Error ? error.message : String(error)}`);
    return compiled;
  }
  const raw = parseRaw(markdown);
  for (const spec of gaps) {
    const fill = fills.find((f) => f.id === spec.id);
    if (!fill) continue;
    const keys = raw.standards.find((r) => r.title === spec.title)?.keys ?? {};
    applyFill(spec, fill, keys);
  }
  return compiled;
}

export function applyFill(spec: CompiledStandard, fill: GapFill, explicitKeys: Record<string, string>): void {
  const unresolved = new Set(spec.unresolved);
  if (unresolved.has("kind") && !explicitKeys["kind"]) {
    spec.kind = fill.kind;
    delete spec.latency;
    delete spec.a11y;
    delete spec.cve;
    delete spec.agent;
    if (fill.kind === "latency") {
      if (fill.threshold_ms && fill.threshold_ms > 0) {
        spec.latency = { metric: fill.metric ?? "lcp", thresholdMs: Math.round(fill.threshold_ms), runs: 5, aggregate: "median", profile: "mobile" };
        if (spec.pages.length === 0 && spec.pagesFrom === "list") spec.pages = ["/"];
        unresolved.delete("kind");
      } else {
        // A latency standard without a number cannot be checked cheaply; keep it as an agent rubric.
        spec.kind = "agent";
        spec.agent = { rubric: fill.rubric ?? spec.text };
        unresolved.delete("kind");
      }
    } else if (fill.kind === "a11y") {
      spec.a11y = { impacts: fill.impacts?.length ? fill.impacts : ["serious", "critical"] };
      if (spec.pages.length === 0 && spec.pagesFrom === "list") spec.pages = ["/"];
      unresolved.delete("kind");
    } else if (fill.kind === "cve") {
      spec.cve = { feed: "osv", minSeverity: fill.min_severity ?? "high" };
      unresolved.delete("kind");
    } else {
      spec.agent = { rubric: fill.rubric ?? spec.text };
      unresolved.delete("kind");
    }
  }
  if (unresolved.has("latency.thresholdMs") && spec.latency && fill.threshold_ms && fill.threshold_ms > 0) {
    spec.latency.thresholdMs = Math.round(fill.threshold_ms);
    unresolved.delete("latency.thresholdMs");
  }
  spec.unresolved = [...unresolved];
  spec.source = "model";
}

const GAP_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["standards"],
  properties: {
    standards: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "kind", "threshold_ms", "metric", "impacts", "min_severity", "rubric"],
        properties: {
          id: { type: "string" },
          kind: { type: "string", enum: ["latency", "a11y", "cve", "agent"] },
          threshold_ms: { anyOf: [{ type: "number" }, { type: "null" }] },
          metric: { anyOf: [{ type: "string", enum: ["lcp", "ttfb"] }, { type: "null" }] },
          impacts: {
            anyOf: [{ type: "array", items: { type: "string", enum: ["minor", "moderate", "serious", "critical"] } }, { type: "null" }],
          },
          min_severity: { anyOf: [{ type: "string", enum: ["low", "moderate", "high", "critical"] }, { type: "null" }] },
          rubric: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
      },
    },
  },
} as const;

const SYSTEM = `You turn a team's plain-English engineering standards into strict, machine-checkable specs.

Each standard has one kind:
- latency: a page-load time budget. Needs threshold_ms and metric (lcp unless the text says time to first byte).
- a11y: automated accessibility checks with axe-core. impacts lists the axe impact levels that count as a failure.
- cve: known vulnerabilities in dependencies, from OSV. min_severity is the lowest severity that counts.
- agent: anything else. Write rubric as a short markdown list of concrete, independently checkable criteria; never vague ones.

Only decide what the text supports. Use null for fields that do not apply to the kind. If a standard reads like latency but states no number, classify it as agent and write a rubric.`;

/** Claude-backed gap filler (Messages API, structured output). */
export class ClaudeGapFiller implements GapFiller {
  constructor(
    private client: Anthropic,
    private model: string,
  ) {}

  async fill(markdown: string, gaps: CompiledStandard[]): Promise<GapFill[]> {
    const ask = gaps.map((g) => ({ id: g.id, title: g.title, text: g.text, unresolved: g.unresolved }));
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: 4096,
      system: SYSTEM,
      messages: [
        {
          role: "user",
          content: `Here is the STANDARDS.md file:\n\n<standards_md>\n${markdown}\n</standards_md>\n\nThe deterministic parser could not fully resolve these standards. Return one entry per id, using the same ids:\n\n${JSON.stringify(ask, null, 2)}`,
        },
      ],
      output_config: { format: { type: "json_schema", schema: GAP_SCHEMA } },
    });
    if (response.stop_reason !== "end_turn") {
      throw new Error(`compile model stopped with ${response.stop_reason}`);
    }
    const text = response.content.find((b) => b.type === "text");
    if (!text || text.type !== "text") throw new Error("compile model returned no text");
    const parsed = JSON.parse(text.text) as { standards: GapFill[] };
    const known = new Set(gaps.map((g) => g.id));
    return parsed.standards.filter((s) => known.has(s.id));
  }
}
