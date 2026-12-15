// Deterministic STANDARDS.md parser. No model calls: explicit `- key: value`
// lines win, obvious things are inferred from the sentence, and anything that
// could not be resolved is listed in `unresolved` so the compile step can ask
// a model to fill only those gaps.

import type {
  AxeImpact,
  CompiledStandard,
  CompiledStandards,
  Kind,
  OnFail,
  Severity,
} from "./types";

export interface RawStandard {
  title: string;
  text: string;
  keys: Record<string, string>;
}

export interface RawStandards {
  site: string | null;
  standards: RawStandard[];
}

const KEY_LINE = /^\s*[-*]\s+([A-Za-z][A-Za-z0-9 _-]*?)\s*:\s*(.+?)\s*$/;

export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return slug || "standard";
}

/** Split the markdown into the top-level `site:` and one block per `##` heading. */
export function parseRaw(markdown: string): RawStandards {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let site: string | null = null;
  const standards: RawStandard[] = [];
  let current: RawStandard | null = null;
  let textLines: string[] = [];
  let inFence = false;

  const flush = () => {
    if (!current) return;
    current.text = textLines.join(" ").replace(/\s+/g, " ").trim();
    standards.push(current);
    current = null;
    textLines = [];
  };

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const heading = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading && !line.startsWith("###")) {
      flush();
      current = { title: heading[1]!.trim(), text: "", keys: {} };
      continue;
    }
    if (/^#\s/.test(line)) {
      // A new top-level heading ends the current standard.
      flush();
      continue;
    }
    if (!current) {
      const m = /^\s*(?:[-*]\s+)?site\s*:\s*(\S+)\s*$/i.exec(line);
      if (m) site = m[1]!.replace(/\/+$/, "");
      continue;
    }
    const kv = KEY_LINE.exec(line);
    if (kv) {
      current.keys[kv[1]!.toLowerCase().replace(/[\s_]+/g, "-")] = kv[2]!;
      continue;
    }
    if (line.trim() && !/^###/.test(line)) textLines.push(line.trim());
  }
  flush();
  return { site, standards };
}

/** "6h" | "30m" | "1d" | "90s" | "daily" | "hourly" | "weekly" -> seconds. */
export function parseDuration(value: string): number | null {
  const v = value.trim().toLowerCase();
  if (v === "hourly") return 3600;
  if (v === "daily") return 86400;
  if (v === "weekly") return 7 * 86400;
  const m = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|weeks?)$/.exec(v);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]![0];
  const mult = unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86400 : 7 * 86400;
  return Math.round(n * mult);
}

/** Find a time threshold such as "under 600 ms", "< 2s", "within 1.5 seconds". */
export function parseThresholdMs(text: string): number | null {
  const m = /(?:under|below|less than|within|at most|<=?|≤)\s*(\d+(?:[.,]\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?)\b/i.exec(text) ??
    /^\s*(\d+(?:[.,]\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?)\s*$/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]!.replace(",", "."));
  return Math.round(/^m/i.test(m[2]!) ? n : n * 1000);
}

const SEVERITIES: Severity[] = ["low", "moderate", "high", "critical"];
const IMPACTS: AxeImpact[] = ["minor", "moderate", "serious", "critical"];

export function parseSeverity(value: string): Severity | null {
  const v = value.toLowerCase().replace("medium", "moderate");
  // "high and up" / "high+" / ">= high" all mean the first severity named.
  let best: { s: Severity; at: number } | null = null;
  for (const s of SEVERITIES) {
    const at = v.indexOf(s);
    if (at >= 0 && (!best || at < best.at)) best = { s, at };
  }
  return best?.s ?? null;
}

function parseImpacts(text: string): AxeImpact[] | null {
  const t = text.toLowerCase();
  const named = IMPACTS.filter((i) => new RegExp(`\\b${i}\\b`).test(t));
  if (named.length === 0) return null;
  if (/\b(and up|or (higher|worse|above)|\+)/.test(t)) {
    const min = Math.min(...named.map((i) => IMPACTS.indexOf(i)));
    return IMPACTS.slice(min);
  }
  return named;
}

function parseOnFail(value: string | undefined): { onFail: OnFail; explicit: boolean } {
  if (!value) return { onFail: { action: "pr", autoMerge: "none" }, explicit: false };
  const v = value.toLowerCase();
  const first = v.split(/[,;]/)[0]!.trim();
  let action: OnFail["action"] = "pr";
  if (/^(issue|issue only|report|notify)$/.test(first)) action = "issue";
  else if (/^(none|nothing|ignore|off)$/.test(first)) action = "none";
  else if (/\b(pr|pull request|fix)\b/.test(first)) action = "pr";
  const autoMerge: OnFail["autoMerge"] = /auto-?\s?merge/.test(v) && !/no auto-?\s?merge/.test(v) ? "patch" : "none";
  return { onFail: { action, autoMerge }, explicit: true };
}

function inferKind(raw: RawStandard): Kind | null {
  const k = raw.keys;
  const explicit = k["kind"]?.toLowerCase().trim();
  if (explicit) {
    if (explicit === "latency" || explicit === "performance" || explicit === "speed") return "latency";
    if (explicit === "a11y" || explicit === "accessibility" || explicit === "axe") return "a11y";
    if (explicit === "cve" || explicit === "security" || explicit === "dependencies") return "cve";
    if (explicit === "agent" || explicit === "custom") return "agent";
  }
  if (k["feed"] || k["severity"]) return "cve";
  if (k["measure"] && /\b(lcp|ttfb|fcp|load)\b/i.test(k["measure"])) return "latency";
  if (k["threshold"]) return "latency";
  if (k["rubric"]) return "agent";
  const hay = `${raw.title} ${raw.text}`.toLowerCase();
  if (/\baxe\b|accessib|a11y|wcag/.test(hay)) return "a11y";
  if (/\bosv\b|\bcves?\b|advisor(y|ies)|vulnerab/.test(hay)) return "cve";
  if (parseThresholdMs(raw.text) !== null && /\b(load|fast|latency|lcp|ttfb|respon)/.test(hay)) return "latency";
  return null;
}

const DEFAULT_EVERY: Record<Kind, number> = {
  latency: 6 * 3600,
  a11y: 24 * 3600,
  cve: 6 * 3600,
  agent: 24 * 3600,
};

export function compileRaw(raw: RawStandard, usedIds: Set<string>): CompiledStandard {
  const k = raw.keys;
  const unresolved: string[] = [];
  let inferred = false;

  let kind = inferKind(raw);
  if (!k["kind"]) inferred = true;
  if (!kind) {
    kind = "agent";
    unresolved.push("kind");
  }

  let id = slugify(raw.title);
  for (let n = 2; usedIds.has(id); n++) id = `${slugify(raw.title)}-${n}`;
  usedIds.add(id);

  // pages
  let pages: string[] = [];
  let pagesFrom: CompiledStandard["pagesFrom"] = "list";
  const pagesValue = k["pages"] ?? k["page"] ?? k["urls"] ?? k["url"];
  if (pagesValue) {
    if (/^(sitemap|all|every page|all pages)$/i.test(pagesValue.trim())) pagesFrom = "sitemap";
    else pages = pagesValue.split(/[,\s]+/).map((p) => p.trim()).filter(Boolean);
  } else if (kind === "latency" || kind === "a11y") {
    if (/\b(any|every|all) pages?\b/i.test(raw.text) && kind === "a11y") pagesFrom = "sitemap";
    else pages = ["/"];
    inferred = true;
  }

  // schedule
  let everySeconds: number | null = DEFAULT_EVERY[kind];
  if (k["every"]) {
    const v = k["every"].trim().toLowerCase();
    if (v === "never" || v === "off") everySeconds = null;
    else {
      const d = parseDuration(v);
      if (d === null) unresolved.push("every");
      else everySeconds = Math.max(d, 300);
    }
  }
  const alsoOn = (k["also-on"] ?? k["on"] ?? "").toLowerCase();
  const onPullRequest = /\b(pr|prs|pull request|pull requests|preview|previews)\b/.test(alsoOn);

  const { onFail } = parseOnFail(k["on-fail"]);
  if (kind !== "cve") onFail.autoMerge = "none";

  const spec: CompiledStandard = {
    id,
    title: raw.title,
    text: raw.text,
    kind,
    pages,
    pagesFrom,
    schedule: { everySeconds, onPullRequest },
    onFail,
    unresolved,
    source: "explicit",
  };

  if (kind === "latency") {
    const measure = (k["measure"] ?? "").toLowerCase();
    const metric = /\bttfb\b/.test(measure) || (!measure && /\bttfb\b|first byte/i.test(raw.text)) ? "ttfb" : "lcp";
    const thresholdMs =
      (k["threshold"] ? parseThresholdMs(k["threshold"]) ?? parseThresholdMs(`under ${k["threshold"]}`) : null) ??
      parseThresholdMs(raw.text) ??
      parseThresholdMs(measure);
    const runsMatch = /(\d+)\s*runs?/.exec(measure) ?? /(\d+)/.exec(k["runs"] ?? "");
    const runs = Math.min(Math.max(runsMatch ? Number(runsMatch[1]) : 5, 1), 15);
    const aggregate = /\bp75\b|75th/.test(measure) ? "p75" : "median";
    const profile = /\bdesktop\b/.test(measure) || /\bdesktop\b/i.test(k["profile"] ?? "") ? "desktop" : "mobile";
    if (thresholdMs === null) unresolved.push("latency.thresholdMs");
    spec.latency = { metric, thresholdMs: thresholdMs ?? 2500, runs, aggregate, profile };
  } else if (kind === "a11y") {
    const impacts = parseImpacts(k["impact"] ?? k["impacts"] ?? "") ?? parseImpacts(raw.text) ?? (["serious", "critical"] as AxeImpact[]);
    spec.a11y = { impacts };
  } else if (kind === "cve") {
    const minSeverity = parseSeverity(k["severity"] ?? "") ?? parseSeverity(raw.text) ?? "high";
    const feed = (k["feed"] ?? "osv").toLowerCase().trim();
    if (feed !== "osv") unresolved.push("cve.feed");
    spec.cve = { feed: "osv", minSeverity };
  } else {
    spec.agent = { rubric: k["rubric"] ?? raw.text };
  }

  if (unresolved.length === 0 && inferred) spec.source = "inferred";
  return spec;
}

/** Parse STANDARDS.md into compiled specs using only deterministic rules. */
export function parseStandards(markdown: string): CompiledStandards {
  const raw = parseRaw(markdown);
  const used = new Set<string>();
  return {
    version: 1,
    site: raw.site,
    standards: raw.standards.map((s) => compileRaw(s, used)),
  };
}

/** Resolve a page entry (path or absolute URL) against the site (or an override base). */
export function resolvePageUrl(page: string, base: string | null): string | null {
  if (/^https?:\/\//i.test(page)) {
    if (!base) return page;
    // An absolute URL stays absolute unless it is on the declared site.
    return page;
  }
  if (!base) return null;
  return new URL(page.startsWith("/") ? page : `/${page}`, base.endsWith("/") ? base : `${base}/`).toString();
}

/** Canonical JSON for `.standards/compiled.json` (stable key order, trailing newline). */
export function serializeCompiled(compiled: CompiledStandards): string {
  return `${JSON.stringify(compiled, null, 2)}\n`;
}

export function validateCompiled(value: unknown): CompiledStandards {
  const v = value as CompiledStandards;
  if (!v || typeof v !== "object" || v.version !== 1 || !Array.isArray(v.standards)) {
    throw new Error("compiled.json: expected { version: 1, standards: [...] }");
  }
  const ids = new Set<string>();
  for (const s of v.standards) {
    if (!s || typeof s.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(s.id)) throw new Error(`compiled.json: bad id ${JSON.stringify(s?.id)}`);
    if (ids.has(s.id)) throw new Error(`compiled.json: duplicate id ${s.id}`);
    ids.add(s.id);
    if (!["latency", "a11y", "cve", "agent"].includes(s.kind)) throw new Error(`compiled.json: ${s.id}: bad kind`);
    if (!Array.isArray(s.pages)) throw new Error(`compiled.json: ${s.id}: pages must be an array`);
    if (!s.schedule || !s.onFail) throw new Error(`compiled.json: ${s.id}: missing schedule/onFail`);
    if (s.kind === "latency" && !(s.latency && s.latency.thresholdMs > 0)) throw new Error(`compiled.json: ${s.id}: latency needs thresholdMs`);
    if (s.kind === "a11y" && !s.a11y) throw new Error(`compiled.json: ${s.id}: missing a11y`);
    if (s.kind === "cve" && !s.cve) throw new Error(`compiled.json: ${s.id}: missing cve`);
  }
  return v;
}
