import { randomUUID } from "node:crypto";
import { JobBudget } from "../agents/budget.js";
import type { ResearchContext } from "../agents/context.js";
import { runInvestigation } from "../agents/orchestrator.js";
import { configError, errorMessage, isCancelled, notFound, validationError } from "../core/errors.js";
import type { NexusConfig } from "../core/config.js";
import type { Logger } from "../core/logger.js";
import { redact } from "../core/secrets.js";
import { Semaphore, nowIso, sha256, sleep } from "../core/util.js";
import type { ProviderChain } from "../recovery/fallback.js";
import { classifyError } from "../recovery/retry.js";
import type { ReportInput } from "../research/types.js";
import { TERMINAL, type JobRecord, type JobStore } from "./store.js";

export interface SubmitResult { job: JobRecord; duplicate: "none" | "active" | "reused_completed" }

export function idempotencyKey(input: ReportInput): string {
  const norm = {
    m: input.mode, t: input.topic.toLowerCase().replace(/\s+/g, " ").trim(), d: input.depth,
    tr: [...(input.tracks ?? [])].sort(), f: [...(input.focus ?? [])].map(x => x.toLowerCase().trim()).sort(),
    q: [...(input.questions ?? [])].map(x => x.toLowerCase().trim()).sort(), c: input.claim?.toLowerCase().trim() ?? "",
  };
  return sha256(JSON.stringify(norm));
}

export interface ManagerDeps {
  config: NexusConfig;
  store: JobStore;
  chain: ProviderChain;
  logger: Logger;
  ownerId?: string;
  clock?: () => number;
}

export class JobManager {
  readonly owner: string;
  private readonly running = new Map<string, { ac: AbortController; reason?: "cancel" | "timeout" | "shutdown" | "lease" }>();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private stopped = true;
  private readonly clock: () => number;

  constructor(private readonly d: ManagerDeps) {
    this.owner = d.ownerId ?? `${process.pid}-${randomUUID().slice(0, 8)}`;
    this.clock = d.clock ?? Date.now;
  }

  /** Begin claiming and running jobs. Safe to call once; also resumes anything a crashed process left behind. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const n = this.d.store.reapCancelled();
    if (n) this.d.logger.info("finalised orphaned cancellations", { count: n });
    this.timer = setInterval(() => void this.tick(), this.d.config.pollIntervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  /** Stop accepting work, abort in-flight jobs, and hand them back so another process can resume them. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    const ids = [...this.running.keys()];
    for (const id of ids) { const r = this.running.get(id)!; r.reason = "shutdown"; r.ac.abort(); }
    const deadline = Date.now() + 5_000;
    while (this.running.size > 0 && Date.now() < deadline) await sleep(25);
  }

  kick(): void { if (!this.stopped) void this.tick(); }

  // ---------------- public API ----------------
  submit(input: ReportInput, opts: { force?: boolean; parentTaskId?: string } = {}): SubmitResult {
    if (this.d.chain.configured().length === 0) {
      throw configError("No research provider is configured, so a research job cannot run.", "Set FIRECRAWL_API_KEY (run `node nexus-server.mjs setup`, or see .env.example), then retry.");
    }
    const key = idempotencyKey(input);
    if (!opts.force) {
      const active = this.d.store.findActiveByKey(key);
      if (active) return { job: active, duplicate: "active" };
      const hours = this.d.config.reuseCompletedWithinHours;
      if (hours > 0) {
        const since = new Date(this.clock() - hours * 3_600_000).toISOString();
        const done = this.d.store.findRecentCompletedByKey(key, since);
        if (done) return { job: done, duplicate: "reused_completed" };
      }
    }
    const job = this.d.store.create({ id: randomUUID(), type: input.mode, input, idempotencyKey: key, maxAttempts: this.d.config.jobMaxAttempts, ...(opts.parentTaskId ? { parentTaskId: opts.parentTaskId } : {}) });
    this.kick();
    return { job, duplicate: "none" };
  }

  get(id: string): JobRecord | undefined { return this.d.store.get(id); }

  async waitFor(id: string, maxMs: number): Promise<JobRecord | undefined> {
    const end = Date.now() + Math.max(0, maxMs);
    let job = this.get(id);
    while (job && !TERMINAL.includes(job.status) && Date.now() < end) {
      await sleep(Math.min(300, Math.max(10, end - Date.now())));
      job = this.get(id);
    }
    return job;
  }

  cancel(id: string) {
    const result = this.d.store.requestCancel(id);
    const run = this.running.get(id);
    if (result === "cancelling" && run) { run.reason = "cancel"; run.ac.abort(); }
    return result;
  }

  retry(id: string): JobRecord {
    const job = this.get(id);
    if (!job) throw notFound(`No job with id ${id}.`, "Use nexus_list_jobs to see available jobs.");
    if (!["failed", "cancelled"].includes(job.status)) throw validationError(`Job ${id} is ${job.status}; only failed or cancelled jobs can be retried.`);
    if (job.type === "legacy_v2") throw validationError("Jobs imported from Nexus v2 cannot be resumed. Start a new research job instead.");
    this.d.store.requeue(id, this.d.config.jobMaxAttempts);
    this.kick();
    return this.get(id)!;
  }

  // ---------------- scheduler ----------------
  private async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      this.d.store.reapCancelled();
      while (!this.stopped && this.running.size < this.d.config.maxConcurrentJobs) {
        const job = this.d.store.claimNext(this.owner, this.d.config.leaseMs);
        if (!job) break;
        this.d.store.addEvent(job.id, "info", `Attempt ${job.attempts}/${job.maxAttempts} started`, { owner: this.owner });
        void this.execute(job);
      }
    } catch (err) {
      this.d.logger.error("scheduler tick failed", { error: errorMessage(err) });
    } finally {
      this.ticking = false;
    }
  }

  private async execute(job: JobRecord): Promise<void> {
    const { store, config, logger } = this.d;
    const handle: { ac: AbortController; reason?: "cancel" | "timeout" | "shutdown" | "lease" } = { ac: new AbortController() };
    this.running.set(job.id, handle);
    const log = logger.child({ job: job.id });
    const budget = new JobBudget(config, job.usage);
    let lastBeat = Date.now();
    const watcher = setInterval(() => {
      try {
        if (store.isCancelRequested(job.id)) { handle.reason = "cancel"; handle.ac.abort(); return; }
        if (Date.now() - lastBeat >= config.leaseMs / 3) {
          lastBeat = Date.now();
          if (!store.heartbeat(job.id, this.owner, config.leaseMs)) { handle.reason = "lease"; handle.ac.abort(); }
        }
      } catch (e) { log.warn("watcher error", { error: errorMessage(e) }); }
    }, Math.min(1_000, Math.max(50, config.leaseMs / 6)));
    const timeout = setTimeout(() => { handle.reason = "timeout"; handle.ac.abort(); }, config.jobTimeoutMs);

    const ctx: ResearchContext = {
      config, chain: this.d.chain, budget, signal: handle.ac.signal, logger: log,
      checkpoints: store.checkpointStore(job.id), pages: store.pageStore(job.id),
      requestSem: new Semaphore(config.maxConcurrentRequests), inflight: new Map(),
      event: (level, message, data) => { store.addEvent(job.id, level, redact(message), data); log[level](message, data); },
      now: this.clock,
    };

    try {
      const outcome = await runInvestigation(ctx, job.input, (pct, phase) => store.setProgress(job.id, this.owner, pct, phase, budget.usage));
      const usage = budget.usage;
      const evidence = outcome.report.sources.length > 0;
      if (outcome.cancelled || handle.ac.signal.aborted) return this.onAborted(job, handle.reason, outcome.report, evidence, usage);

      store.saveReport(job.id, outcome.report);
      if (outcome.fatal) {
        const msg = `${outcome.fatal.message} (permanent ${outcome.fatal.kind} fault; retrying will not help until it is fixed)`;
        store.addEvent(job.id, "error", msg);
        store.finish(job.id, this.owner, { status: "failed", outcome: evidence ? "partial" : null, error: redact(msg), errorKind: outcome.fatal.kind, usage });
        return;
      }
      if (outcome.incomplete.length === 0) {
        store.finish(job.id, this.owner, { status: "completed", outcome: "complete", usage });
        store.addEvent(job.id, "info", "Job completed");
        return;
      }
      const attemptsLeft = job.attempts < job.maxAttempts;
      if (outcome.retryable && attemptsLeft) {
        const delay = Math.min(10 * 60_000, config.jobRetryBaseDelayMs * 2 ** (job.attempts - 1));
        store.scheduleRetry(job.id, this.owner, new Date(this.clock() + delay), `Tracks incomplete after provider errors: ${outcome.incomplete.join(", ")}`, "retryable", usage);
        store.addEvent(job.id, "warn", `Waiting ${Math.round(delay / 1000)}s before attempt ${job.attempts + 1}; completed tracks and cached pages will be reused`, { incomplete: outcome.incomplete });
        return;
      }
      if (evidence) {
        const msg = `Finished with gaps: tracks not completed: ${outcome.incomplete.join(", ")}. See confidenceLimitations in the report.`;
        store.finish(job.id, this.owner, { status: "completed", outcome: "partial", error: msg, errorKind: "partial", usage });
        store.addEvent(job.id, "warn", msg);
      } else {
        const msg = "No sources could be collected from any track. " + (outcome.report.failedTracks.flatMap(f => f.errors).slice(0, 2).join(" | ") || "");
        store.finish(job.id, this.owner, { status: "failed", outcome: null, error: redact(msg), errorKind: "no_evidence", usage });
        store.addEvent(job.id, "error", msg);
      }
    } catch (err) {
      const usage = budget.usage;
      if (handle.ac.signal.aborted || isCancelled(err)) return this.onAborted(job, handle.reason, undefined, false, usage);
      const c = classifyError(err);
      const msg = redact(errorMessage(err));
      log.error("job crashed", { error: msg });
      if (c.retryable && job.attempts < job.maxAttempts) {
        store.scheduleRetry(job.id, this.owner, new Date(this.clock() + Math.min(600_000, config.jobRetryBaseDelayMs * 2 ** (job.attempts - 1))), msg, c.kind, usage);
        store.addEvent(job.id, "warn", `Unexpected retryable error, rescheduled: ${msg}`);
      } else {
        store.finish(job.id, this.owner, { status: "failed", error: msg, errorKind: c.kind, usage });
        store.addEvent(job.id, "error", `Job failed: ${msg}`);
      }
    } finally {
      clearInterval(watcher);
      clearTimeout(timeout);
      this.running.delete(job.id);
      if (!this.stopped) this.kick();
    }
  }

  private onAborted(job: JobRecord, reason: "cancel" | "timeout" | "shutdown" | "lease" | undefined, report: import("../reports/types.js").ResearchReport | undefined, evidence: boolean, usage: import("../research/types.js").UsageStats): void {
    const { store } = this.d;
    if (reason === "lease") { this.d.logger.warn("lease lost; another worker owns this job", { job: job.id }); return; }
    if (reason === "shutdown") { store.release(job.id, this.owner); store.addEvent(job.id, "info", "Released during shutdown; will resume on next start"); return; }
    if (report && evidence) store.saveReport(job.id, report);
    if (reason === "timeout") {
      const msg = `Job exceeded the ${Math.round(this.d.config.jobTimeoutMs / 1000)}s time limit.`;
      if (evidence) store.finish(job.id, this.owner, { status: "completed", outcome: "partial", error: msg, errorKind: "timeout", usage });
      else store.finish(job.id, this.owner, { status: "failed", error: msg, errorKind: "timeout", usage });
      store.addEvent(job.id, "error", msg);
      return;
    }
    store.finish(job.id, this.owner, { status: "cancelled", outcome: evidence ? "partial" : null, error: "Cancelled by request" + (evidence ? "; evidence gathered before cancellation was kept" : ""), errorKind: "cancelled", usage });
    store.addEvent(job.id, "warn", "Job cancelled");
  }
}

export { nowIso };
