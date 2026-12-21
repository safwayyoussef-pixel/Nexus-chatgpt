import { createRequire } from "node:module";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { nowIso, safeJsonParse } from "../core/util.js";
import type { StoredPage } from "../agents/context.js";
import type { ReportInput, UsageStats } from "../research/types.js";
import type { ResearchReport, Synthesis } from "../reports/types.js";

export type JobStatus = "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled";
export const TERMINAL: JobStatus[] = ["completed", "failed", "cancelled"];

export interface JobRecord {
  id: string;
  type: "research" | "verify_claim" | "legacy_v2";
  topic: string;
  input: ReportInput;
  status: JobStatus;
  outcome: "complete" | "partial" | null;
  progress: number;
  phase: string | null;
  createdAt: string;
  startedAt: string | null;
  updatedAt: string;
  completedAt: string | null;
  nextRunAt: string | null;
  attempts: number;
  maxAttempts: number;
  error: string | null;
  errorKind: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  cancelRequested: boolean;
  idempotencyKey: string;
  usage: UsageStats;
  parentTaskId: string | null;
}

export interface JobEvent { id: number; jobId: string; ts: string; level: string; message: string; data: unknown }
export interface TaskStep { id: string; title: string; kind: "research" | "verify" | "write" | "code" | "review" | "other"; status: "pending" | "in_progress" | "done" | "blocked" | "skipped"; notes?: string; jobId?: string; deliverableId?: string; dependsOn?: string[] }
export interface TaskRecord { id: string; title: string; goal: string; status: "active" | "completed" | "abandoned"; steps: TaskStep[]; createdAt: string; updatedAt: string }
export interface DeliverableRecord { id: string; jobId: string | null; taskId: string | null; kind: string; format: string; title: string; path: string; bytes: number; sha256: string; createdAt: string }

const SCHEMA_VERSION = 3;
// Loaded lazily so the CLI can install its warning filter first (node:sqlite prints an ExperimentalWarning on load).
const nodeRequire = createRequire(import.meta.url);
const loadSqlite = () => nodeRequire("node:sqlite") as typeof import("node:sqlite");

function mapJob(r: Record<string, unknown>): JobRecord {
  const s = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
  return {
    id: String(r.id), type: String(r.type) as JobRecord["type"], topic: String(r.topic),
    input: safeJsonParse<ReportInput>(String(r.input_json), { topic: String(r.topic), mode: "research", depth: "standard" }),
    status: String(r.status) as JobStatus, outcome: s("outcome") as JobRecord["outcome"], progress: Number(r.progress), phase: s("phase"),
    createdAt: String(r.created_at), startedAt: s("started_at"), updatedAt: String(r.updated_at), completedAt: s("completed_at"), nextRunAt: s("next_run_at"),
    attempts: Number(r.attempts), maxAttempts: Number(r.max_attempts), error: s("error"), errorKind: s("error_kind"),
    leaseOwner: s("lease_owner"), leaseExpiresAt: s("lease_expires_at"), cancelRequested: Number(r.cancel_requested) === 1,
    idempotencyKey: String(r.idempotency_key),
    usage: { searches: 0, scrapes: 0, retries: 0, failures: 0, estimatedCredits: 0, cachedHits: 0, ...safeJsonParse<Partial<UsageStats>>(String(r.usage_json), {}) },
    parentTaskId: s("parent_task_id"),
  };
}

export class JobStore {
  readonly db: DatabaseSync;
  private stmts = new Map<string, StatementSync>();

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new (loadSqlite().DatabaseSync)(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 8000; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;");
    this.migrate();
    if (dbPath !== ":memory:") { try { fs.chmodSync(dbPath, 0o600); } catch { /* best effort */ } }
  }

  close(): void { this.db.close(); }
  private st(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this.stmts.set(sql, s); }
    return s;
  }

  private migrate(): void {
    const ver = Number((this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    if (ver >= SCHEMA_VERSION) return;
    const legacy = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='jobs'").get()
      && !this.db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='input_json'").get();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (legacy) this.db.exec("ALTER TABLE jobs RENAME TO jobs_v2_legacy");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS jobs (
          id TEXT PRIMARY KEY, type TEXT NOT NULL, topic TEXT NOT NULL, input_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued','running','waiting','completed','failed','cancelled')),
          outcome TEXT, progress INTEGER NOT NULL DEFAULT 0, phase TEXT,
          created_at TEXT NOT NULL, started_at TEXT, updated_at TEXT NOT NULL, completed_at TEXT, next_run_at TEXT,
          attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
          error TEXT, error_kind TEXT, lease_owner TEXT, lease_expires_at TEXT,
          cancel_requested INTEGER NOT NULL DEFAULT 0, idempotency_key TEXT NOT NULL,
          usage_json TEXT NOT NULL DEFAULT '{}', priority INTEGER NOT NULL DEFAULT 0, parent_task_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, next_run_at);
        CREATE INDEX IF NOT EXISTS idx_jobs_idem ON jobs(idempotency_key, status);
        CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC);
        CREATE TABLE IF NOT EXISTS job_events (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, ts TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL, data_json TEXT);
        CREATE INDEX IF NOT EXISTS idx_events_job ON job_events(job_id, id);
        CREATE TABLE IF NOT EXISTS checkpoints (job_id TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (job_id, key));
        CREATE TABLE IF NOT EXISTS pages (job_id TEXT NOT NULL, source_id TEXT NOT NULL, url TEXT NOT NULL, data_json TEXT NOT NULL, PRIMARY KEY (job_id, source_id));
        CREATE TABLE IF NOT EXISTS reports (job_id TEXT PRIMARY KEY, report_json TEXT NOT NULL, synthesis_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, status TEXT NOT NULL, steps_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS deliverables (id TEXT PRIMARY KEY, job_id TEXT, task_id TEXT, kind TEXT NOT NULL, format TEXT NOT NULL, title TEXT NOT NULL, path TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, created_at TEXT NOT NULL);
      `);
      if (legacy) this.importLegacy();
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  /** Bring Nexus v2 job history forward (jobs + saved report JSON). v2 reports keep their original shape. */
  private importLegacy(): void {
    const rows = this.db.prepare("SELECT * FROM jobs_v2_legacy").all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      const status = (["queued", "running", "completed", "failed", "cancelled"].includes(String(r.status)) ? String(r.status) : "failed") as JobStatus;
      const finalStatus: JobStatus = status === "running" || status === "queued" ? "cancelled" : status;
      const input: ReportInput = { topic: String(r.topic), mode: "research", depth: "standard" };
      this.db.prepare(`INSERT OR IGNORE INTO jobs (id,type,topic,input_json,status,progress,created_at,updated_at,completed_at,error,idempotency_key,attempts,max_attempts)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,1,1)`).run(
        String(r.id), "legacy_v2", String(r.topic), JSON.stringify(input), finalStatus, Number(r.progress ?? 0), String(r.created_at), String(r.updated_at), String(r.updated_at),
        finalStatus === "cancelled" && status !== "cancelled" ? "Interrupted before upgrade to Nexus v3 (not resumed)." : (r.error ? String(r.error) : null), "legacy:" + String(r.id));
      const rp = r.result_path ? String(r.result_path) : "";
      if (rp && fs.existsSync(rp)) {
        try {
          const json = fs.readFileSync(rp, "utf8");
          JSON.parse(json);
          this.db.prepare("INSERT OR IGNORE INTO reports (job_id, report_json, created_at, updated_at) VALUES (?,?,?,?)").run(String(r.id), json, String(r.created_at), String(r.updated_at));
        } catch { /* unreadable legacy report is skipped */ }
      }
    }
  }

  // ---------------- jobs ----------------
  create(job: { id: string; type: JobRecord["type"]; input: ReportInput; idempotencyKey: string; maxAttempts: number; parentTaskId?: string | null }): JobRecord {
    const now = nowIso();
    this.st(`INSERT INTO jobs (id,type,topic,input_json,status,created_at,updated_at,max_attempts,idempotency_key,parent_task_id) VALUES (?,?,?,?, 'queued',?,?,?,?,?)`)
      .run(job.id, job.type, job.input.topic, JSON.stringify(job.input), now, now, job.maxAttempts, job.idempotencyKey, job.parentTaskId ?? null);
    this.addEvent(job.id, "info", "Job created");
    return this.get(job.id)!;
  }

  get(id: string): JobRecord | undefined {
    const r = this.st("SELECT * FROM jobs WHERE id = ?").get(id);
    return r ? mapJob(r as Record<string, unknown>) : undefined;
  }

  findActiveByKey(key: string): JobRecord | undefined {
    const r = this.st("SELECT * FROM jobs WHERE idempotency_key = ? AND status IN ('queued','running','waiting') ORDER BY created_at DESC LIMIT 1").get(key);
    return r ? mapJob(r as Record<string, unknown>) : undefined;
  }
  findRecentCompletedByKey(key: string, sinceIso: string): JobRecord | undefined {
    const r = this.st("SELECT * FROM jobs WHERE idempotency_key = ? AND status = 'completed' AND outcome = 'complete' AND completed_at >= ? ORDER BY completed_at DESC LIMIT 1").get(key, sinceIso);
    return r ? mapJob(r as Record<string, unknown>) : undefined;
  }

  list(opts: { status?: JobStatus; limit?: number; offset?: number } = {}): { jobs: JobRecord[]; total: number } {
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
    const offset = Math.max(0, opts.offset ?? 0);
    const where = opts.status ? "WHERE status = ?" : "";
    const args = opts.status ? [opts.status] : [];
    const rows = this.db.prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as Array<Record<string, unknown>>;
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM jobs ${where}`).get(...args) as { n: number }).n);
    return { jobs: rows.map(mapJob), total };
  }

  counts(): Record<JobStatus, number> {
    const out: Record<JobStatus, number> = { queued: 0, running: 0, waiting: 0, completed: 0, failed: 0, cancelled: 0 };
    for (const r of this.db.prepare("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status").all() as Array<{ status: JobStatus; n: number }>) out[r.status] = Number(r.n);
    return out;
  }

  /**
   * Atomically claim the next runnable job (queued, due-for-retry, or running with an expired lease = crashed worker).
   * BEGIN IMMEDIATE serialises claimers across processes sharing the DB, so a job is never executed twice at once.
   */
  claimNext(owner: string, leaseMs: number, now = new Date()): JobRecord | undefined {
    const nowS = now.toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare(`SELECT id FROM jobs WHERE cancel_requested = 0 AND (
          status = 'queued' OR (status = 'waiting' AND (next_run_at IS NULL OR next_run_at <= ?)) OR (status = 'running' AND lease_expires_at < ?)
        ) ORDER BY priority DESC, created_at ASC LIMIT 1`).get(nowS, nowS) as { id: string } | undefined;
      if (!row) { this.db.exec("COMMIT"); return undefined; }
      const lease = new Date(now.getTime() + leaseMs).toISOString();
      this.db.prepare(`UPDATE jobs SET status='running', lease_owner=?, lease_expires_at=?, attempts=attempts+1, started_at=COALESCE(started_at, ?), updated_at=?, error=NULL, error_kind=NULL, next_run_at=NULL WHERE id=?`)
        .run(owner, lease, nowS, nowS, row.id);
      this.db.exec("COMMIT");
      return this.get(row.id);
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  /** Finalise cancellations nobody is running: queued/waiting jobs, or running jobs whose worker died. */
  reapCancelled(now = new Date()): number {
    const nowS = now.toISOString();
    const r = this.db.prepare(`UPDATE jobs SET status='cancelled', completed_at=?, updated_at=?, lease_owner=NULL, lease_expires_at=NULL, phase='cancelled'
      WHERE cancel_requested = 1 AND status IN ('queued','waiting','running') AND (status != 'running' OR lease_expires_at < ?)`).run(nowS, nowS, nowS);
    return Number(r.changes);
  }

  heartbeat(id: string, owner: string, leaseMs: number): boolean {
    const now = new Date();
    const r = this.st("UPDATE jobs SET lease_expires_at=?, updated_at=? WHERE id=? AND lease_owner=? AND status='running'").run(new Date(now.getTime() + leaseMs).toISOString(), now.toISOString(), id, owner);
    return Number(r.changes) === 1;
  }

  isCancelRequested(id: string): boolean {
    const r = this.st("SELECT cancel_requested AS c FROM jobs WHERE id=?").get(id) as { c: number } | undefined;
    return r?.c === 1;
  }

  setProgress(id: string, owner: string, progress: number, phase: string, usage?: UsageStats): void {
    this.st("UPDATE jobs SET progress=MAX(progress, ?), phase=?, updated_at=?, usage_json=COALESCE(?, usage_json) WHERE id=? AND lease_owner=?")
      .run(Math.max(0, Math.min(99, Math.round(progress))), phase, nowIso(), usage ? JSON.stringify(usage) : null, id, owner);
  }

  finish(id: string, owner: string, r: { status: "completed" | "failed" | "cancelled"; outcome?: "complete" | "partial" | null; error?: string | null; errorKind?: string | null; usage?: UsageStats }): boolean {
    const now = nowIso();
    const res = this.st(`UPDATE jobs SET status=?, outcome=?, error=?, error_kind=?, progress=CASE WHEN ?='completed' THEN 100 ELSE progress END, phase=?, completed_at=?, updated_at=?, lease_owner=NULL, lease_expires_at=NULL, next_run_at=NULL, usage_json=COALESCE(?, usage_json) WHERE id=? AND lease_owner=?`)
      .run(r.status, r.outcome ?? null, r.error ?? null, r.errorKind ?? null, r.status, r.status, now, now, r.usage ? JSON.stringify(r.usage) : null, id, owner);
    return Number(res.changes) === 1;
  }

  scheduleRetry(id: string, owner: string, nextRunAt: Date, error: string, errorKind: string, usage?: UsageStats): boolean {
    const res = this.st(`UPDATE jobs SET status='waiting', next_run_at=?, error=?, error_kind=?, phase='waiting to retry', updated_at=?, lease_owner=NULL, lease_expires_at=NULL, usage_json=COALESCE(?, usage_json) WHERE id=? AND lease_owner=?`)
      .run(nextRunAt.toISOString(), error, errorKind, nowIso(), usage ? JSON.stringify(usage) : null, id, owner);
    return Number(res.changes) === 1;
  }

  /** Graceful shutdown: hand a running job back so the next process resumes it immediately (does not burn an attempt). */
  release(id: string, owner: string): boolean {
    const now = nowIso();
    const r = this.st(`UPDATE jobs SET status='waiting', next_run_at=?, attempts=MAX(0, attempts-1), phase='released (shutdown) - will resume', updated_at=?, lease_owner=NULL, lease_expires_at=NULL WHERE id=? AND lease_owner=? AND status='running'`).run(now, now, id, owner);
    return Number(r.changes) === 1;
  }

  /** Returns what happened so callers can report it accurately. */
  requestCancel(id: string): "cancelled" | "cancelling" | "already_finished" | "not_found" {
    const job = this.get(id);
    if (!job) return "not_found";
    if (TERMINAL.includes(job.status)) return "already_finished";
    const now = nowIso();
    if (job.status === "running") {
      this.st("UPDATE jobs SET cancel_requested=1, updated_at=? WHERE id=?").run(now, id);
      this.addEvent(id, "warn", "Cancellation requested");
      return "cancelling";
    }
    this.st("UPDATE jobs SET status='cancelled', cancel_requested=1, completed_at=?, updated_at=?, phase='cancelled' WHERE id=? AND status IN ('queued','waiting')").run(now, now, id);
    this.addEvent(id, "warn", "Cancelled before it started running");
    return "cancelled";
  }

  /** Re-queue a failed or cancelled job; completed checkpoints and cached pages make the rerun cheap. */
  requeue(id: string, maxAttempts: number): boolean {
    const now = nowIso();
    const r = this.st(`UPDATE jobs SET status='queued', cancel_requested=0, error=NULL, error_kind=NULL, completed_at=NULL, next_run_at=NULL, phase='queued', max_attempts=attempts + ?, updated_at=? WHERE id=? AND status IN ('failed','cancelled')`).run(maxAttempts, now, id);
    if (Number(r.changes) === 1) this.addEvent(id, "info", "Job re-queued for another attempt (cached results are reused)");
    return Number(r.changes) === 1;
  }

  // ---------------- events / checkpoints / pages ----------------
  addEvent(jobId: string, level: string, message: string, data?: unknown): void {
    this.st("INSERT INTO job_events (job_id, ts, level, message, data_json) VALUES (?,?,?,?,?)").run(jobId, nowIso(), level, message.slice(0, 500), data === undefined ? null : JSON.stringify(data).slice(0, 4000));
  }
  events(jobId: string, limit = 50): JobEvent[] {
    const rows = this.db.prepare("SELECT * FROM (SELECT * FROM job_events WHERE job_id=? ORDER BY id DESC LIMIT ?) ORDER BY id ASC").all(jobId, limit) as Array<Record<string, unknown>>;
    return rows.map(r => ({ id: Number(r.id), jobId, ts: String(r.ts), level: String(r.level), message: String(r.message), data: safeJsonParse<unknown>(r.data_json as string | null, undefined) }));
  }
  checkpointStore(jobId: string) {
    return {
      get: <T>(key: string): T | undefined => {
        const r = this.st("SELECT value_json FROM checkpoints WHERE job_id=? AND key=?").get(jobId, key) as { value_json: string } | undefined;
        return r ? safeJsonParse<T | undefined>(r.value_json, undefined) : undefined;
      },
      set: (key: string, value: unknown): void => {
        this.st("INSERT INTO checkpoints (job_id,key,value_json,updated_at) VALUES (?,?,?,?) ON CONFLICT(job_id,key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at").run(jobId, key, JSON.stringify(value), nowIso());
      },
    };
  }
  pageStore(jobId: string) {
    return {
      get: (sourceId: string): StoredPage | undefined => {
        const r = this.st("SELECT data_json FROM pages WHERE job_id=? AND source_id=?").get(jobId, sourceId) as { data_json: string } | undefined;
        return r ? safeJsonParse<StoredPage | undefined>(r.data_json, undefined) : undefined;
      },
      put: (p: StoredPage): void => {
        this.st("INSERT INTO pages (job_id,source_id,url,data_json) VALUES (?,?,?,?) ON CONFLICT(job_id,source_id) DO UPDATE SET data_json=excluded.data_json").run(jobId, p.sourceId, p.url, JSON.stringify(p));
      },
    };
  }

  // ---------------- reports ----------------
  saveReport(jobId: string, report: ResearchReport): void {
    const now = nowIso();
    this.st("INSERT INTO reports (job_id, report_json, created_at, updated_at) VALUES (?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET report_json=excluded.report_json, updated_at=excluded.updated_at").run(jobId, JSON.stringify(report), now, now);
  }
  getReport(jobId: string): { report: ResearchReport | Record<string, unknown>; synthesis?: Synthesis; updatedAt: string } | undefined {
    const r = this.st("SELECT report_json, synthesis_json, updated_at FROM reports WHERE job_id=?").get(jobId) as { report_json: string; synthesis_json: string | null; updated_at: string } | undefined;
    if (!r) return undefined;
    const synthesis = safeJsonParse<Synthesis | undefined>(r.synthesis_json, undefined);
    return { report: JSON.parse(r.report_json) as ResearchReport, ...(synthesis ? { synthesis } : {}), updatedAt: r.updated_at };
  }
  saveSynthesis(jobId: string, s: Synthesis): boolean {
    const r = this.st("UPDATE reports SET synthesis_json=?, updated_at=? WHERE job_id=?").run(JSON.stringify(s), nowIso(), jobId);
    return Number(r.changes) === 1;
  }

  // ---------------- tasks ----------------
  saveTask(t: TaskRecord): void {
    this.st("INSERT INTO tasks (id,title,goal,status,steps_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, goal=excluded.goal, status=excluded.status, steps_json=excluded.steps_json, updated_at=excluded.updated_at")
      .run(t.id, t.title, t.goal, t.status, JSON.stringify(t.steps), t.createdAt, t.updatedAt);
  }
  getTask(id: string): TaskRecord | undefined {
    const r = this.st("SELECT * FROM tasks WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return r ? { id: String(r.id), title: String(r.title), goal: String(r.goal), status: String(r.status) as TaskRecord["status"], steps: safeJsonParse<TaskStep[]>(String(r.steps_json), []), createdAt: String(r.created_at), updatedAt: String(r.updated_at) } : undefined;
  }
  listTasks(limit = 20): TaskRecord[] {
    const rows = this.db.prepare("SELECT id FROM tasks ORDER BY created_at DESC LIMIT ?").all(Math.min(limit, 100)) as Array<{ id: string }>;
    return rows.map(r => this.getTask(r.id)!).filter(Boolean);
  }

  // ---------------- deliverables ----------------
  addDeliverable(d: DeliverableRecord): void {
    this.st("INSERT INTO deliverables (id,job_id,task_id,kind,format,title,path,bytes,sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run(d.id, d.jobId, d.taskId, d.kind, d.format, d.title, d.path, d.bytes, d.sha256, d.createdAt);
  }
  getDeliverable(id: string): DeliverableRecord | undefined {
    const r = this.st("SELECT * FROM deliverables WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return r ? mapDeliverable(r) : undefined;
  }
  listDeliverables(limit = 20): DeliverableRecord[] {
    return (this.db.prepare("SELECT * FROM deliverables ORDER BY created_at DESC LIMIT ?").all(Math.min(limit, 100)) as Array<Record<string, unknown>>).map(mapDeliverable);
  }
}

function mapDeliverable(r: Record<string, unknown>): DeliverableRecord {
  return { id: String(r.id), jobId: r.job_id ? String(r.job_id) : null, taskId: r.task_id ? String(r.task_id) : null, kind: String(r.kind), format: String(r.format), title: String(r.title), path: String(r.path), bytes: Number(r.bytes), sha256: String(r.sha256), createdAt: String(r.created_at) };
}
