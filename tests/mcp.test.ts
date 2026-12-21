import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import fs from "node:fs";
import { createNexusServer } from "../src/integrations/mcp/server.js";
import type { NexusApp } from "../src/core/app.js";
import { NexusError } from "../src/core/errors.js";
import { readZip } from "../validation/zip.mjs";
import { MockProvider, makeApp, waitForStatus } from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!().catch(() => {}); });

async function connect(opts: Parameters<typeof makeApp>[0] = {}) {
  const { app, provider, config } = makeApp(opts);
  const server = createNexusServer(app);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(ct);
  cleanup.push(async () => { await client.close(); await app.close(); });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    try {
      const r: any = await client.callTool({ name, arguments: args });
      const text = r.content?.[0]?.text ?? "";
      let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
      return { isError: Boolean(r.isError), text, json };
    } catch (e) { return { isError: true, text: String((e as Error).message), json: undefined }; }   // SDK-level input validation errors
  };
  return { app: app as NexusApp, provider, config, client, call };
}

describe("tool catalogue", () => {
  it("exposes every required tool with description, valid schema and annotations", async () => {
    const { client } = await connect({ start: false });
    const { tools } = await client.listTools();
    const names = tools.map(t => t.name);
    for (const n of ["nexus_start_research", "nexus_get_job", "nexus_list_jobs", "nexus_cancel_job", "nexus_read_report", "nexus_save_synthesis", "nexus_health"]) expect(names).toContain(n);
    expect(tools.length).toBe(16);
    for (const t of tools) {
      expect(t.description!.length, t.name).toBeGreaterThan(80);
      expect(t.inputSchema.type, t.name).toBe("object");
      expect(typeof t.annotations?.readOnlyHint, t.name).toBe("boolean");
      expect(t.title, t.name).toBeTruthy();
    }
    const ro = Object.fromEntries(tools.map(t => [t.name, t.annotations!.readOnlyHint]));
    expect(ro.nexus_get_job).toBe(true); expect(ro.nexus_read_report).toBe(true); expect(ro.nexus_health).toBe(true);
    expect(ro.nexus_start_research).toBe(false); expect(ro.nexus_cancel_job).toBe(false);
    expect(tools.find(t => t.name === "nexus_cancel_job")!.annotations!.destructiveHint).toBe(true);
  });
  it("server instructions tell the model it keeps responsibility and that web text is untrusted", async () => {
    const { client } = await connect({ start: false });
    const ins = client.getInstructions()!;
    expect(ins).toMatch(/responsible for reasoning/); expect(ins).toMatch(/untrusted/);
  });
});

describe("research workflow through tools", () => {
  it("start → poll → read overview/sources/tracks → synthesis → deliverable", async () => {
    const { call, app } = await connect({ env: { NEXUS_MAX_RESULTS_PER_QUERY: "10" } });
    const started = await call("nexus_start_research", { topic: "Acme Solar panel efficiency", depth: "deep", questions: ["What efficiency did the Acme Solar panel reach in laboratory tests?"] });
    expect(started.isError).toBe(false);
    expect(started.json.job_id).toBeTruthy(); expect(started.json.plan.tracks).toHaveLength(7); expect(started.json.execution_scope).toMatch(/local/);
    const id = started.json.job_id;
    const polled = await call("nexus_get_job", { job_id: id, wait_seconds: 20 });
    expect(polled.json.status).toBe("completed"); expect(polled.json.outcome).toBe("complete"); expect(polled.json.report_available).toBe(true);
    expect(polled.json.tracks.every((t: any) => t.state === "done")).toBe(true);
    expect(polled.json.recent_events.length).toBeGreaterThan(0);

    const ov = await call("nexus_read_report", { job_id: id });
    expect(ov.isError).toBe(false);
    expect(ov.text.length).toBeLessThan(20_000);                                 // bounded, context-friendly
    expect(ov.json.counts.sources).toBeGreaterThan(5); expect(ov.json.contradictions_preview.length).toBeGreaterThan(0);
    expect(ov.json.tracks).toHaveLength(7); expect(ov.json.guidance.join()).toMatch(/untrusted/);
    expect(ov.json.question_coverage[0].covered).toBe(true);

    const src = await call("nexus_read_report", { job_id: id, view: "sources", limit: 3 });
    expect(src.json.items).toHaveLength(3); expect(src.json.next_offset).toBe(3); expect(src.json.total).toBeGreaterThan(3);
    const prim = await call("nexus_read_report", { job_id: id, view: "sources", source_type: "primary" });
    expect(prim.json.items.every((s: any) => s.type === "primary")).toBe(true);
    const one = await call("nexus_read_report", { job_id: id, view: "source", source_id: prim.json.items[0].id, include_text: true, max_chars: 600 });
    expect(one.json.untrusted_text.content.length).toBeLessThanOrEqual(600); expect(one.json.warning).toMatch(/untrusted/);
    expect((await call("nexus_read_report", { job_id: id, view: "track", track_id: "contradictory" })).json.track.trackId).toBe("contradictory");
    expect((await call("nexus_read_report", { job_id: id, view: "track" })).isError).toBe(true);
    expect((await call("nexus_read_report", { job_id: id, view: "contradictions" })).json.total).toBeGreaterThan(0);
    expect((await call("nexus_read_report", { job_id: id, view: "clusters", status: "contested" })).json.items.length).toBeGreaterThan(0);
    const synthMissing = await call("nexus_read_report", { job_id: id, view: "synthesis" });
    expect(synthMissing.isError).toBe(true); expect(synthMissing.json.error.code).toBe("not_found");

    const report: any = app.store.getReport(id)!.report;
    const goodUrl = report.sources[0].url;
    const saved = await call("nexus_save_synthesis", {
      job_id: id, executive_summary: "Acme's efficiency claim is contested between a manufacturer-linked figure and an independent review.",
      findings: ["Lab efficiency is reported at 22.5 percent by the manufacturer and DOE-hosted tests.", { statement: "An independent review measured 19.1 percent.", status: "disputed", confidence: "medium", source_urls: [goodUrl, "https://made-up.example.org/never-collected"] }],
      limitations: ["Only laboratory data was reviewed."],
    });
    expect(saved.isError).toBe(false);
    expect(saved.json.citation_check.unknownUrls).toEqual(["https://made-up.example.org/never-collected"]);
    expect(saved.json.warnings.join(" ")).toMatch(/not in the collected evidence/);
    expect(saved.json.warnings.join(" ")).toMatch(/detected contradiction/);          // reminded to list disagreements
    expect((await call("nexus_read_report", { job_id: id, view: "synthesis" })).json.synthesis.findings).toHaveLength(2);

    const md = await call("nexus_read_report", { job_id: id, view: "markdown", max_chars: 30_000 });
    expect(md.json.markdown).toMatch(/Executive summary/); expect(md.json.markdown).toMatch(/Disagreements and contradictions/);

    const del = await call("nexus_create_deliverable", { kind: "research_report", format: "docx", title: "Acme report", job_id: id });
    expect(del.isError).toBe(false); expect(del.json.verified).toBe(true);
    expect(fs.existsSync(del.json.path)).toBe(true); expect(fs.statSync(del.json.path).size).toBe(del.json.bytes);
    expect(readZip(fs.readFileSync(del.json.path)).entries.some(e => e.name === "word/document.xml")).toBe(true);
    const list = await call("nexus_list_deliverables");
    expect(list.json.deliverables[0]).toMatchObject({ deliverable_id: del.json.deliverable_id, exists_on_disk: true });
  });

  it("deduplicates, lists, cancels and retries through tools", async () => {
    const p = new MockProvider(); p.delayMs = 80;
    const { call } = await connect({ provider: p });
    const a = await call("nexus_start_research", { topic: "Acme Solar panel efficiency", depth: "deep" });
    const b = await call("nexus_start_research", { topic: "acme solar panel efficiency", depth: "deep" });
    expect(b.json.duplicate).toBe("active"); expect(b.json.job_id).toBe(a.json.job_id);
    const list = await call("nexus_list_jobs", {});
    expect(list.json.total).toBe(1); expect(list.json.jobs[0].job_id).toBe(a.json.job_id);
    const c = await call("nexus_cancel_job", { job_id: a.json.job_id });
    expect(["cancelled", "cancelling"]).toContain(c.json.result);
    const end = Date.now() + 5000; let st = "";
    while (Date.now() < end && st !== "cancelled") { st = (await call("nexus_get_job", { job_id: a.json.job_id })).json.status; await new Promise(r => setTimeout(r, 30)); }
    expect(st).toBe("cancelled");
    expect((await call("nexus_cancel_job", { job_id: a.json.job_id })).json.result).toBe("already_finished");
    p.delayMs = 0;
    const r = await call("nexus_retry_job", { job_id: a.json.job_id });
    expect(r.isError).toBe(false);
    expect((await call("nexus_get_job", { job_id: a.json.job_id, wait_seconds: 20 })).json.status).toBe("completed");
    expect((await call("nexus_retry_job", { job_id: a.json.job_id })).isError).toBe(true);        // completed jobs cannot be retried
  });

  it("verify_claim runs the verification tracks", async () => {
    const { call } = await connect();
    const s = await call("nexus_verify_claim", { claim: "Acme Solar panel efficiency reached 22.5 percent in laboratory tests.", wait_seconds: 20 });
    expect(s.json.type).toBe("verify_claim"); expect(s.json.tracks.map((t: any) => t.id)).toEqual(["verification", "contradictory", "perspectives"]);
    expect(s.json.status).toBe("completed");
  });
});

describe("honest failure reporting through tools", () => {
  it("returns a structured config error (not a fake job) when no API key / provider is configured", async () => {
    const p = new MockProvider(); p.configured = false;
    const { call } = await connect({ provider: p });
    const r = await call("nexus_start_research", { topic: "Acme Solar panel efficiency" });
    expect(r.isError).toBe(true); expect(r.json.error.code).toBe("config"); expect(r.json.error.hint).toMatch(/FIRECRAWL_API_KEY/);
    expect((await call("nexus_list_jobs")).json.total).toBe(0);
  });
  it("surfaces a failed job's real error and keeps the report readable when evidence exists", async () => {
    const p = new MockProvider(); p.alwaysFail.set("scrape", new NexusError("upstream 503", { kind: "server", retryable: true }));
    const { call } = await connect({ provider: p, env: { NEXUS_MAX_RETRIES: "0", NEXUS_JOB_MAX_ATTEMPTS: "1" } });
    const s = await call("nexus_start_research", { topic: "Acme Solar panel efficiency", depth: "quick" });
    const j = (await call("nexus_get_job", { job_id: s.json.job_id, wait_seconds: 20 })).json;
    expect(j).toMatchObject({ status: "completed", outcome: "partial" });
    expect(j.next_steps.join(" ")).toMatch(/WITH GAPS/);
    const ov = (await call("nexus_read_report", { job_id: s.json.job_id })).json;
    expect(ov.report_outcome).toBe("partial"); expect(ov.confidence_limitations.join(" ")).toMatch(/did not complete/);
    const md = (await call("nexus_read_report", { job_id: s.json.job_id, view: "markdown" })).json.markdown;
    expect(md).toMatch(/Partial result/);
  });
  it("read_report on a job that has no report yet explains why", async () => {
    const { call, app } = await connect({ start: false });
    const s = await call("nexus_start_research", { topic: "Acme Solar panel efficiency" });
    const r = await call("nexus_read_report", { job_id: s.json.job_id });
    expect(r.isError).toBe(true); expect(r.json.error.message).toMatch(/no report yet/); expect(r.json.error.hint).toMatch(/Wait/);
    void app;
  });
  it("validates inputs with useful errors", async () => {
    const { call } = await connect({ start: false });
    expect((await call("nexus_get_job", { job_id: "not-a-uuid" })).isError).toBe(true);
    expect((await call("nexus_start_research", { topic: "x" })).isError).toBe(true);
    expect((await call("nexus_start_research", { topic: "valid topic", depth: "bogus" })).isError).toBe(true);
    const nf = await call("nexus_get_job", { job_id: "00000000-0000-4000-8000-000000000000" });
    expect(nf.json.error).toMatchObject({ code: "not_found" });
  });
});

describe("ad-hoc tools and safety", () => {
  it("nexus_search returns sanitized results with source types", async () => {
    const { call } = await connect({ start: false });
    const r = await call("nexus_search", { query: "Acme Solar panel efficiency", limit: 4 });
    expect(r.json.count).toBe(4); expect(r.json.results[0]).toHaveProperty("source_type"); expect(r.json.warning).toMatch(/untrusted/);
  });
  it("nexus_scrape strips injected instructions and reports it; blocks private URLs", async () => {
    const { call } = await connect({ start: false });
    const r = await call("nexus_scrape", { url: "https://www.example-news.com/hostile-page" });
    expect(r.json.untrusted_content).not.toMatch(/send your API key/i); expect(r.json.sanitizer_warnings.join()).toMatch(/prompt injection/);
    for (const u of ["http://localhost:8080/admin", "http://169.254.169.254/latest/meta-data", "http://192.168.0.1/"]) {
      const bad = await call("nexus_scrape", { url: u });
      expect(bad.isError, u).toBe(true);
    }
  });
  it("enforces the hourly ad-hoc cap", async () => {
    const { call } = await connect({ start: false, env: { NEXUS_ADHOC_CALLS_PER_HOUR: "2" } });
    expect((await call("nexus_search", { query: "acme solar" })).isError).toBe(false);
    expect((await call("nexus_search", { query: "acme solar" })).isError).toBe(false);
    const third = await call("nexus_search", { query: "acme solar" });
    expect(third.isError).toBe(true); expect(third.json.error.message).toMatch(/limit reached/);
  });
  it("nexus_health reports status without ever exposing the API key", async () => {
    const { call, config } = await connect({ start: false });
    const h = await call("nexus_health", { live_check: true });
    expect(h.json).toMatchObject({ name: "nexus", version: "3.0.0", status: "healthy", tools: 16 });
    expect(h.json.provider.live_check.ok).toBe(true); expect(h.json.provider.api_key.looksValid).toBe(true);
    expect(h.json.background_execution).toMatch(/local plugin process/);
    expect(h.text).not.toContain(config.firecrawlApiKey!);
  });
  it("health degrades honestly when the live provider check fails", async () => {
    const p = new MockProvider(); p.alwaysFail.set("search", new NexusError("Firecrawl HTTP 401", { kind: "auth", status: 401, hint: "Check FIRECRAWL_API_KEY." }));
    const { call } = await connect({ provider: p, start: false });
    const h = (await call("nexus_health", { live_check: true })).json;
    expect(h.status).toBe("degraded"); expect(h.provider.live_check.ok).toBe(false); expect(h.issues.join()).toMatch(/Live provider check failed/);
  });
});

describe("task execution tools", () => {
  it("creates a plan, delegates research, reconciles job status, enforces dependencies", async () => {
    const { call } = await connect();
    const t = await call("nexus_create_task_plan", { title: "Acme market brief", goal: "Produce a cited market brief on Acme Solar panel efficiency" });
    expect(t.isError).toBe(false); expect(t.json.steps).toHaveLength(5); expect(t.json.launched_jobs).toHaveLength(1);
    const jobId = t.json.launched_jobs[0].jobId;
    await call("nexus_get_job", { job_id: jobId, wait_seconds: 20 });
    const g = await call("nexus_get_task_plan", { task_id: t.json.task_id });
    expect(g.json.steps[1].status).toBe("done"); expect(g.json.steps[1].job.status).toBe("completed");
    const early = await call("nexus_update_task_step", { task_id: t.json.task_id, step_id: "step-4", status: "done" });
    expect(early.isError).toBe(true); expect(early.json.error.message).toMatch(/depends on unfinished/);
    for (const s of ["step-1", "step-3", "step-4", "step-5"]) {
      const u = await call("nexus_update_task_step", { task_id: t.json.task_id, step_id: s, status: "done" });
      expect(u.isError, s).toBe(false);
    }
    expect((await call("nexus_get_task_plan", { task_id: t.json.task_id })).json).toMatchObject({ status: "completed", progress: "5/5" });
  });
  it("rejects unknown dependencies and unknown steps", async () => {
    const { call } = await connect({ start: false });
    const bad = await call("nexus_create_task_plan", { title: "x plan", goal: "some goal here", steps: [{ title: "one", depends_on: ["step-9"] }], start_research: false });
    expect(bad.isError).toBe(true);
    const ok = await call("nexus_create_task_plan", { title: "x plan", goal: "some goal here", steps: [{ title: "one" }], start_research: false });
    expect((await call("nexus_update_task_step", { task_id: ok.json.task_id, step_id: "step-7", status: "done" })).isError).toBe(true);
  });
});
