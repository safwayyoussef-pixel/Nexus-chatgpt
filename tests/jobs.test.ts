import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import { createApp, type NexusApp } from "../src/core/app.js";
import { silentLogger } from "../src/core/logger.js";
import { NexusError } from "../src/core/errors.js";
import { JobStore } from "../src/jobs/store.js";
import { idempotencyKey } from "../src/jobs/manager.js";
import { MockProvider, makeApp, testConfig, tmpDir, waitForStatus } from "./helpers.js";

const apps: NexusApp[] = [];
const track = <T extends { app: NexusApp }>(x: T) => { apps.push(x.app); return x; };
afterEach(async () => { while (apps.length) await apps.pop()!.close().catch(() => {}); });
const input = (topic = "Acme Solar panel efficiency", depth: "quick" | "standard" | "deep" = "quick") => ({ topic, mode: "research" as const, depth });
const transient = (n: number) => Array.from({ length: n }, () => new NexusError("503", { kind: "server", retryable: true }));

describe("job lifecycle and persistence", () => {
  it("creates, runs, completes and stores a job with timestamps, progress, usage and events", async () => {
    const { app } = track(makeApp());
    const { job, duplicate } = app.manager.submit(input());
    expect(duplicate).toBe("none"); expect(job.id).toMatch(/^[0-9a-f-]{36}$/); expect(["queued", "running"]).toContain(job.status);
    expect(job.createdAt).toBeTruthy();
    const done = await waitForStatus(app, job.id, ["completed", "failed"]);
    expect(done.status).toBe("completed"); expect(done.outcome).toBe("complete");
    expect(done.progress).toBe(100); expect(done.startedAt).toBeTruthy(); expect(done.completedAt).toBeTruthy();
    expect(Date.parse(done.completedAt!)).toBeGreaterThanOrEqual(Date.parse(done.startedAt!));
    expect(done.attempts).toBe(1); expect(done.usage.searches).toBeGreaterThan(0); expect(done.usage.estimatedCredits).toBeGreaterThan(0);
    expect(app.store.getReport(job.id)).toBeTruthy();
    expect(app.store.events(job.id).map(e => e.message).join("|")).toMatch(/Job created.*Attempt 1\/3 started.*Job completed/);
  });

  it("walks through queued → running → completed with monotonic progress", async () => {
    const p = new MockProvider(); p.delayMs = 20;
    const { app } = track(makeApp({ provider: p }));
    const { job } = app.manager.submit(input("Acme Solar panel efficiency", "standard"));
    const seen = new Set<string>(); let last = -1;
    for (;;) {
      const j = app.manager.get(job.id)!;
      seen.add(j.status); expect(j.progress).toBeGreaterThanOrEqual(last); last = j.progress;
      if (j.status === "completed") break;
      await new Promise(r => setTimeout(r, 10));
    }
    expect(seen.has("running")).toBe(true);
  });

  it("persists across restarts (new process, same database)", async () => {
    const dir = tmpDir();
    const a = track(makeApp({ dir }));
    const { job } = a.app.manager.submit(input());
    await waitForStatus(a.app, job.id, ["completed"]);
    await a.app.close(); apps.pop();
    const b = track(makeApp({ dir, provider: new MockProvider() }));
    const again = b.app.manager.get(job.id)!;
    expect(again.status).toBe("completed");
    expect(b.app.store.getReport(job.id)).toBeTruthy();
    expect(b.app.store.list().total).toBe(1);
    expect(b.provider.calls.search).toHaveLength(0);
  });

  it("lists with status filters and pagination, newest first", async () => {
    const { app } = track(makeApp());
    const ids: string[] = [];
    for (const t of ["alpha solar topic", "beta solar topic", "gamma solar topic"]) { ids.push(app.manager.submit(input(t)).job.id); await new Promise(r => setTimeout(r, 5)); }
    for (const id of ids) await waitForStatus(app, id, ["completed"]);
    const page1 = app.store.list({ limit: 2 });
    expect(page1.total).toBe(3); expect(page1.jobs.map(j => j.topic)).toEqual(["gamma solar topic", "beta solar topic"]);
    expect(app.store.list({ limit: 2, offset: 2 }).jobs).toHaveLength(1);
    expect(app.store.list({ status: "failed" }).total).toBe(0);
    expect(app.store.counts().completed).toBe(3);
  });

  it("refuses to start without a configured provider (no job is created, no fake success)", () => {
    const p = new MockProvider(); p.configured = false;
    const { app } = track(makeApp({ provider: p }));
    expect(() => app.manager.submit(input())).toThrowError(/No research provider is configured/);
    expect(app.store.list().total).toBe(0);
  });
});

describe("duplicate prevention and credit saving", () => {
  it("returns the active job for an identical request (case/whitespace-insensitive)", () => {
    const { app } = track(makeApp({ start: false }));
    const a = app.manager.submit(input("Acme Solar  panel efficiency"));
    const b = app.manager.submit(input("acme solar panel EFFICIENCY"));
    expect(b.duplicate).toBe("active"); expect(b.job.id).toBe(a.job.id); expect(app.store.list().total).toBe(1);
    expect(app.manager.submit(input("Acme Solar panel efficiency", "deep")).duplicate).toBe("none");
    expect(idempotencyKey(input("x y z"))).toBe(idempotencyKey(input("X  Y  Z")));
  });
  it("reuses a recently completed identical job unless force_new", async () => {
    const { app, provider } = track(makeApp());
    const a = app.manager.submit(input());
    await waitForStatus(app, a.job.id, ["completed"]);
    const calls = provider.calls.search.length;
    const b = app.manager.submit(input());
    expect(b).toMatchObject({ duplicate: "reused_completed" }); expect(b.job.id).toBe(a.job.id);
    expect(provider.calls.search.length).toBe(calls);
    const c = app.manager.submit(input(), { force: true });
    expect(c.duplicate).toBe("none"); expect(c.job.id).not.toBe(a.job.id);
  });
  it("does not reuse partial or failed jobs", async () => {
    const p = new MockProvider(); p.alwaysFail.set("search", new NexusError("401", { kind: "auth", retryable: false, status: 401 }));
    const { app } = track(makeApp({ provider: p }));
    const a = app.manager.submit(input());
    await waitForStatus(app, a.job.id, ["failed"]);
    expect(app.manager.submit(input()).duplicate).toBe("none");
  });
  it("two managers on one database never run the same job twice", async () => {
    const dir = tmpDir();
    const A = track(makeApp({ dir, start: false })), B = track(makeApp({ dir, start: false }));
    const topics = Array.from({ length: 8 }, (_, i) => `acme solar panel topic number ${i} efficiency`);
    const ids = topics.map(t => A.app.manager.submit(input(t)).job.id);
    A.app.manager.start(); B.app.manager.start();
    for (const id of ids) await waitForStatus(A.app, id, ["completed", "failed"], 20_000);
    for (const id of ids) {
      const starts = A.app.store.events(id, 100).filter(e => /^Attempt \d+\/\d+ started/.test(e.message));
      expect(starts, id).toHaveLength(1);
      expect(A.app.store.get(id)!.status).toBe("completed");
    }
    expect(A.provider.calls.search.length).toBeGreaterThan(0); expect(B.provider.calls.search.length).toBeGreaterThan(0);   // work genuinely split
  });
});

describe("cancellation", () => {
  it("cancels a queued job immediately; it never runs", async () => {
    const { app, provider } = track(makeApp({ start: false }));
    const { job } = app.manager.submit(input());
    expect(app.manager.cancel(job.id)).toBe("cancelled");
    expect(app.manager.get(job.id)).toMatchObject({ status: "cancelled" });
    app.manager.start(); await new Promise(r => setTimeout(r, 150));
    expect(provider.calls.search).toHaveLength(0);
    expect(app.manager.cancel(job.id)).toBe("already_finished");
    expect(app.manager.cancel("00000000-0000-0000-0000-000000000000")).toBe("not_found");
  });
  it("stops a running job promptly, keeps gathered evidence, and stops spending", async () => {
    const p = new MockProvider(); p.delayMs = 60;
    const { app } = track(makeApp({ provider: p }));
    const { job } = app.manager.submit(input("Acme Solar panel efficiency", "deep"));
    for (let i = 0; i < 400 && p.calls.search.length < 6; i++) await new Promise(r => setTimeout(r, 10));
    expect(app.manager.cancel(job.id)).toBe("cancelling");
    const done = await waitForStatus(app, job.id, ["cancelled"], 5000);
    expect(done.error).toMatch(/Cancelled/); expect(done.completedAt).toBeTruthy();
    const n = p.calls.search.length + p.calls.scrape.length;
    await new Promise(r => setTimeout(r, 300));
    expect(p.calls.search.length + p.calls.scrape.length).toBe(n);
    expect(app.manager.cancel(job.id)).toBe("already_finished");
  });
  it("a cancelled job can be resumed and reuses cached work", async () => {
    const p = new MockProvider(); p.delayMs = 40;
    const { app } = track(makeApp({ provider: p }));
    const { job } = app.manager.submit(input("Acme Solar panel efficiency", "deep"));
    for (let i = 0; i < 400 && p.calls.search.length < 6; i++) await new Promise(r => setTimeout(r, 10));
    app.manager.cancel(job.id);
    await waitForStatus(app, job.id, ["cancelled"], 5000);
    p.delayMs = 0;
    app.manager.retry(job.id);
    const done = await waitForStatus(app, job.id, ["completed"], 15_000);
    expect(done.outcome).toBe("complete");
    // Only requests that were in flight at the moment of cancellation may be repeated (bounded by request concurrency).
    expect(p.calls.search.length - new Set(p.calls.search).size).toBeLessThanOrEqual(4);
    expect(p.calls.scrape.length - new Set(p.calls.scrape).size).toBeLessThanOrEqual(4);
  });
  it("retry is refused for jobs that are not failed/cancelled", async () => {
    const { app } = track(makeApp());
    const { job } = app.manager.submit(input());
    await waitForStatus(app, job.id, ["completed"]);
    expect(() => app.manager.retry(job.id)).toThrowError(/only failed or cancelled/);
    expect(() => app.manager.retry("00000000-0000-0000-0000-000000000000")).toThrowError(/No job/);
  });
});

describe("failure recovery at job level", () => {
  it("recovers from transient provider errors through in-call retries", async () => {
    const p = new MockProvider(); p.failures.set("search", transient(2)); p.failures.set("scrape", transient(1));
    const { app } = track(makeApp({ provider: p }));
    const { job } = app.manager.submit(input());
    const done = await waitForStatus(app, job.id, ["completed", "failed"]);
    expect(done.status).toBe("completed"); expect(done.outcome).toBe("complete"); expect(done.usage.retries).toBeGreaterThanOrEqual(2);
  });
  it("goes to `waiting`, then resumes only the missing work and completes", async () => {
    const p = new MockProvider(); p.delayMs = 5;
    p.failures.set("search", transient(5));
    const { app } = track(makeApp({ provider: p, env: { NEXUS_MAX_RETRIES: "0", NEXUS_JOB_RETRY_BASE_DELAY_MS: "400" } }));
    const { job } = app.manager.submit(input("Acme Solar panel efficiency", "standard"));
    const waiting = await waitForStatus(app, job.id, ["waiting", "completed", "failed"]);
    expect(waiting.status).toBe("waiting");
    expect(waiting.nextRunAt).toBeTruthy(); expect(waiting.error).toMatch(/incomplete/i);
    expect(app.store.getReport(job.id)).toBeTruthy();              // partial evidence already readable while waiting
    const done = await waitForStatus(app, job.id, ["completed", "failed"], 15_000);
    expect(done.status).toBe("completed"); expect(done.outcome).toBe("complete"); expect(done.attempts).toBe(2);
    expect(new Set(p.calls.scrape).size).toBe(p.calls.scrape.length);   // finished tracks / pages were not redone
    expect(app.store.events(job.id).some(e => /Waiting .*before attempt 2/.test(e.message))).toBe(true);
  });
  it("fails fast on a permanent error (bad key) without retry storms, and says so accurately", async () => {
    const p = new MockProvider(); p.alwaysFail.set("search", new NexusError("Firecrawl HTTP 401: invalid key", { kind: "auth", retryable: false, status: 401 }));
    const { app } = track(makeApp({ provider: p, env: { NEXUS_MAX_RETRIES: "5" } }));
    const { job } = app.manager.submit(input());
    const done = await waitForStatus(app, job.id, ["failed", "completed"]);
    expect(done.status).toBe("failed"); expect(done.errorKind).toBe("auth"); expect(done.attempts).toBe(1);
    expect(done.error).toMatch(/permanent auth fault/);
    expect(new Set(p.calls.search).size).toBe(p.calls.search.length);          // every planned query tried exactly once: no retry storm
    expect(done.outcome).toBeNull();
  });
  it("after exhausting attempts with some evidence → completed/partial, never a false 'complete'", async () => {
    const p = new MockProvider(); p.alwaysFail.set("scrape", new NexusError("upstream 503", { kind: "server", retryable: true }));
    const { app } = track(makeApp({ provider: p, env: { NEXUS_MAX_RETRIES: "0", NEXUS_JOB_MAX_ATTEMPTS: "2", NEXUS_JOB_RETRY_BASE_DELAY_MS: "20" } }));
    const { job } = app.manager.submit(input());
    const done = await waitForStatus(app, job.id, ["completed", "failed"], 15_000);
    expect(done).toMatchObject({ status: "completed", outcome: "partial", attempts: 2 });
    expect(done.error).toMatch(/gaps/);
    const rep = app.store.getReport(job.id)!.report as any;
    expect(rep.outcome).toBe("partial"); expect(rep.confidenceLimitations.join(" ")).toMatch(/did not complete/);
  });
  it("no evidence at all after all attempts → failed with error_kind no_evidence", async () => {
    const p = new MockProvider(); p.alwaysFail.set("search", new NexusError("network down", { kind: "network", retryable: true }));
    const { app } = track(makeApp({ provider: p, env: { NEXUS_MAX_RETRIES: "0", NEXUS_JOB_MAX_ATTEMPTS: "2", NEXUS_JOB_RETRY_BASE_DELAY_MS: "20" } }));
    const { job } = app.manager.submit(input());
    const done = await waitForStatus(app, job.id, ["failed", "completed"], 15_000);
    expect(done).toMatchObject({ status: "failed", errorKind: "no_evidence", attempts: 2 });
  });
  it("a failed job can be retried after the fault is fixed", async () => {
    const p = new MockProvider(); p.alwaysFail.set("search", new NexusError("401", { kind: "auth", retryable: false, status: 401 }));
    const { app } = track(makeApp({ provider: p }));
    const { job } = app.manager.submit(input());
    await waitForStatus(app, job.id, ["failed"]);
    p.alwaysFail.clear();
    app.manager.retry(job.id);
    const done = await waitForStatus(app, job.id, ["completed", "failed"]);
    expect(done).toMatchObject({ status: "completed", outcome: "complete" });
  });
  it("enforces the job time limit", async () => {
    const p = new MockProvider(); p.delayMs = 120;
    const { app } = track(makeApp({ provider: p, env: { NEXUS_JOB_TIMEOUT_MS: "250" } }));
    const { job } = app.manager.submit(input("Acme Solar panel efficiency", "deep"));
    const done = await waitForStatus(app, job.id, ["failed", "completed"], 8000);
    expect(done.errorKind).toBe("timeout"); expect(done.error).toMatch(/time limit/);
  });
});

describe("crash recovery and shutdown", () => {
  it("a job abandoned by a dead worker (expired lease) is resumed by the next worker", async () => {
    const dir = tmpDir();
    const cfg = testConfig({}, dir);
    const store = new JobStore(cfg.dbPath);
    const created = store.create({ id: "11111111-1111-4111-8111-111111111111", type: "research", input: input(), idempotencyKey: "k", maxAttempts: 3 });
    const claimed = store.claimNext("dead-worker", 100)!;
    expect(claimed.status).toBe("running"); expect(claimed.leaseOwner).toBe("dead-worker");
    expect(store.claimNext("other", 60_000)).toBeUndefined();                 // lease still valid: nobody can steal it
    store.db.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), created.id);
    store.close();
    const { app } = track(makeApp({ dir }));
    const done = await waitForStatus(app, created.id, ["completed", "failed"]);
    expect(done.status).toBe("completed"); expect(done.attempts).toBe(2);
  });
  it("graceful shutdown hands the job back without burning an attempt; the next process finishes it", async () => {
    const dir = tmpDir();
    const p = new MockProvider(); p.delayMs = 80;
    const a = makeApp({ dir, provider: p });
    const { job } = a.app.manager.submit(input("Acme Solar panel efficiency", "deep"));
    for (let i = 0; i < 300 && p.calls.search.length < 3; i++) await new Promise(r => setTimeout(r, 10));
    await a.app.manager.stop();
    const mid = a.app.store.get(job.id)!;
    expect(mid.status).toBe("waiting"); expect(mid.attempts).toBe(0); expect(mid.leaseOwner).toBeNull();
    a.app.store.close();
    const b = track(makeApp({ dir }));
    const done = await waitForStatus(b.app, job.id, ["completed"], 15_000);
    expect(done.outcome).toBe("complete");
  });
  it("heartbeats keep a long-running job's lease alive", async () => {
    const p = new MockProvider(); p.delayMs = 150;
    const { app } = track(makeApp({ provider: p, env: { NEXUS_LEASE_MS: "400" } }));
    const { job } = app.manager.submit(input("Acme Solar panel efficiency", "standard"));
    const done = await waitForStatus(app, job.id, ["completed", "failed"], 30_000);
    expect(done.status).toBe("completed"); expect(done.attempts).toBe(1);
  });
});

describe("Nexus v2 database upgrade", () => {
  it("imports v2 job history and reports without losing them", () => {
    const dir = tmpDir();
    const dbPath = path.join(dir, "nexus.sqlite");
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const old = new DatabaseSync(dbPath);
    old.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, topic TEXT NOT NULL, status TEXT NOT NULL, progress INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, result_path TEXT, error TEXT)");
    const rp = path.join(dir, "old-report.json");
    fs.writeFileSync(rp, JSON.stringify({ topic: "old topic", findings: ["f1"] }));
    old.prepare("INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?)").run("old-1", "old topic", "completed", 100, "2025-01-01T00:00:00Z", "2025-01-01T01:00:00Z", rp, null);
    old.prepare("INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?)").run("old-2", "stuck topic", "running", 40, "2025-01-02T00:00:00Z", "2025-01-02T00:10:00Z", null, null);
    old.close();
    const store = new JobStore(dbPath);
    const j1 = store.get("old-1")!, j2 = store.get("old-2")!;
    expect(j1).toMatchObject({ type: "legacy_v2", status: "completed", topic: "old topic" });
    expect(j2.status).toBe("cancelled"); expect(j2.error).toMatch(/Interrupted before upgrade/);
    expect((store.getReport("old-1")!.report as any).findings).toEqual(["f1"]);
    expect(store.list().total).toBe(2);
    store.close();
    expect(new JobStore(dbPath).list().total).toBe(2);                      // second open is a no-op
  });
  it("legacy jobs cannot be resumed", () => {
    const dir = tmpDir();
    const cfg = testConfig({}, dir);
    const s = new JobStore(cfg.dbPath);
    s.create({ id: "22222222-2222-4222-8222-222222222222", type: "legacy_v2", input: input(), idempotencyKey: "legacy", maxAttempts: 1 });
    s.db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run("22222222-2222-4222-8222-222222222222");
    s.close();
    const { app } = track(makeApp({ dir, start: false }));
    expect(() => app.manager.retry("22222222-2222-4222-8222-222222222222")).toThrowError(/Nexus v2/);
  });
});
void createApp; void silentLogger;
