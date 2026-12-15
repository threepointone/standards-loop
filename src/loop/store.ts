// Per-repo state. The Durable Object backs this with SQLite (`SqlStore`);
// tests use `MemoryStore`. All methods are synchronous, like DO SQL.

export interface LoopState {
  standardId: string;
  status: "unknown" | "ok" | "failing";
  failingSince: number | null;
  lastCheckedAt: number | null;
  lastSummary: string | null;
  /** The one issue for this standard (reused across breaches while it exists). */
  issueNumber: number | null;
  /** The one open fix PR, if any. */
  prNumber: number | null;
  /** The running fix session, if any. */
  sessionId: string | null;
  /** Head of the fix branch when the session started, to tell a new push from a stale branch. */
  branchShaAtStart: string | null;
  /** Fix sessions started during the current breach. */
  attempts: number;
  /** A fix was merged; waiting to re-check production. */
  verifyPending: boolean;
  /** CVE only: every advisory in the breach had a patch-level fix. */
  patchOnly: boolean;
}

export interface Measurement {
  standardId: string;
  at: number;
  ok: boolean;
  trigger: string;
  summary: string;
  data: unknown;
}

export interface Store {
  getMeta<T>(key: string): T | null;
  setMeta(key: string, value: unknown): void;
  getLoop(standardId: string): LoopState;
  putLoop(loop: LoopState): void;
  listLoops(): LoopState[];
  findLoopBySession(sessionId: string): LoopState | null;
  findLoopByPull(prNumber: number): LoopState | null;
  addMeasurement(m: Measurement): void;
  recentMeasurements(standardId: string, limit: number): Measurement[];
}

export function emptyLoop(standardId: string): LoopState {
  return {
    standardId,
    status: "unknown",
    failingSince: null,
    lastCheckedAt: null,
    lastSummary: null,
    issueNumber: null,
    prNumber: null,
    sessionId: null,
    branchShaAtStart: null,
    attempts: 0,
    verifyPending: false,
    patchOnly: false,
  };
}

export class MemoryStore implements Store {
  meta = new Map<string, string>();
  loops = new Map<string, LoopState>();
  measurements: Measurement[] = [];

  getMeta<T>(key: string): T | null {
    const v = this.meta.get(key);
    return v === undefined ? null : (JSON.parse(v) as T);
  }
  setMeta(key: string, value: unknown) {
    this.meta.set(key, JSON.stringify(value));
  }
  getLoop(id: string) {
    return structuredClone(this.loops.get(id) ?? emptyLoop(id));
  }
  putLoop(loop: LoopState) {
    this.loops.set(loop.standardId, structuredClone(loop));
  }
  listLoops() {
    return [...this.loops.values()].map((l) => structuredClone(l));
  }
  findLoopBySession(sessionId: string) {
    return this.listLoops().find((l) => l.sessionId === sessionId) ?? null;
  }
  findLoopByPull(prNumber: number) {
    return this.listLoops().find((l) => l.prNumber === prNumber) ?? null;
  }
  addMeasurement(m: Measurement) {
    this.measurements.push(structuredClone(m));
  }
  recentMeasurements(id: string, limit: number) {
    return this.measurements.filter((m) => m.standardId === id).slice(-limit).reverse();
  }
}

type SqlValue = string | number | boolean | null;
export type SqlTag = <T = Record<string, SqlValue>>(strings: TemplateStringsArray, ...values: SqlValue[]) => T[];

const MAX_MEASUREMENTS_PER_STANDARD = 500;

/** SQLite-backed store on the Agents SDK's `this.sql`. */
export class SqlStore implements Store {
  constructor(private sql: SqlTag) {
    sql`CREATE TABLE IF NOT EXISTS sl_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
    sql`CREATE TABLE IF NOT EXISTS sl_loops (standard_id TEXT PRIMARY KEY, session_id TEXT, pr_number INTEGER, state TEXT NOT NULL)`;
    sql`CREATE TABLE IF NOT EXISTS sl_measurements (
      id INTEGER PRIMARY KEY AUTOINCREMENT, standard_id TEXT NOT NULL, at INTEGER NOT NULL,
      ok INTEGER NOT NULL, trigger TEXT NOT NULL, summary TEXT NOT NULL, data TEXT NOT NULL)`;
    sql`CREATE INDEX IF NOT EXISTS sl_measurements_by_standard ON sl_measurements (standard_id, id)`;
  }

  getMeta<T>(key: string): T | null {
    const rows = this.sql<{ value: string }>`SELECT value FROM sl_meta WHERE key = ${key}`;
    return rows[0] ? (JSON.parse(rows[0].value) as T) : null;
  }
  setMeta(key: string, value: unknown) {
    this.sql`INSERT INTO sl_meta (key, value) VALUES (${key}, ${JSON.stringify(value)})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
  }
  getLoop(id: string) {
    const rows = this.sql<{ state: string }>`SELECT state FROM sl_loops WHERE standard_id = ${id}`;
    return rows[0] ? { ...emptyLoop(id), ...(JSON.parse(rows[0].state) as LoopState) } : emptyLoop(id);
  }
  putLoop(loop: LoopState) {
    this.sql`INSERT INTO sl_loops (standard_id, session_id, pr_number, state)
      VALUES (${loop.standardId}, ${loop.sessionId}, ${loop.prNumber}, ${JSON.stringify(loop)})
      ON CONFLICT(standard_id) DO UPDATE SET session_id = excluded.session_id, pr_number = excluded.pr_number, state = excluded.state`;
  }
  listLoops() {
    return this.sql<{ state: string }>`SELECT state FROM sl_loops ORDER BY standard_id`.map((r) => JSON.parse(r.state) as LoopState);
  }
  findLoopBySession(sessionId: string) {
    const rows = this.sql<{ state: string }>`SELECT state FROM sl_loops WHERE session_id = ${sessionId}`;
    return rows[0] ? (JSON.parse(rows[0].state) as LoopState) : null;
  }
  findLoopByPull(prNumber: number) {
    const rows = this.sql<{ state: string }>`SELECT state FROM sl_loops WHERE pr_number = ${prNumber}`;
    return rows[0] ? (JSON.parse(rows[0].state) as LoopState) : null;
  }
  addMeasurement(m: Measurement) {
    // Keep rows small: SQLite rows in a Durable Object are capped at 2 MB.
    const data = JSON.stringify(m.data ?? null);
    this.sql`INSERT INTO sl_measurements (standard_id, at, ok, trigger, summary, data)
      VALUES (${m.standardId}, ${m.at}, ${m.ok ? 1 : 0}, ${m.trigger}, ${m.summary}, ${data.length > 200_000 ? '{"truncated":true}' : data})`;
    this.sql`DELETE FROM sl_measurements WHERE standard_id = ${m.standardId} AND id NOT IN (
      SELECT id FROM sl_measurements WHERE standard_id = ${m.standardId} ORDER BY id DESC LIMIT ${MAX_MEASUREMENTS_PER_STANDARD})`;
  }
  recentMeasurements(id: string, limit: number) {
    return this.sql<{ standard_id: string; at: number; ok: number; trigger: string; summary: string; data: string }>`
      SELECT standard_id, at, ok, trigger, summary, data FROM sl_measurements WHERE standard_id = ${id} ORDER BY id DESC LIMIT ${limit}`.map((r) => ({
      standardId: r.standard_id,
      at: r.at,
      ok: r.ok === 1,
      trigger: r.trigger,
      summary: r.summary,
      data: JSON.parse(r.data),
    }));
  }
}
