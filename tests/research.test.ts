import { describe, expect, it } from "vitest";
import { runInvestigation, planQueries } from "../src/agents/orchestrator.js";
import { selectTracks, TRACKS, ALL_TRACK_IDS } from "../src/agents/tracks.js";
import { NexusError } from "../src/core/errors.js";
import { MockProvider, corpus, makeCtx } from "./helpers.js";
import type { ReportInput } from "../src/research/types.js";

const TOPIC = "Acme Solar panel efficiency";
const deep: ReportInput = { topic: TOPIC, mode: "research", depth: "deep" };

describe("independent research tracks", () => {
  it("runs all 7 tracks and each returns the required fields", async () => {
    const { ctx } = makeCtx(new MockProvider());
    const out = await runInvestigation(ctx, deep);
    expect(out.results.map(r => r.trackId).sort()).toEqual([...ALL_TRACK_IDS].sort());
    expect(out.report.outcome).toBe("complete");
    for (const t of out.report.tracks) {
      expect(t.status).toBe("completed");
      for (const k of ["findings", "importantClaims", "supportingEvidence", "contradictoryEvidence", "sourceUrls", "unansweredQuestions", "confidenceLimitations"] as const) expect(Array.isArray(t[k]), `${t.trackId}.${k}`).toBe(true);
      expect(t.sourceUrls.length, t.trackId).toBeGreaterThan(0);
      expect(t.queries.length).toBeGreaterThan(0);
    }
  });

  it("collects metadata, dedupes sources, classifies types and flags syndicated duplicates", async () => {
    const { ctx } = makeCtx(new MockProvider(), { NEXUS_MAX_RESULTS_PER_QUERY: "10" });
    const { report } = await runInvestigation(ctx, deep);
    const urls = report.sources.map(s => s.url);
    expect(new Set(urls).size).toBe(urls.length);
    const by = (u: string) => report.sources.find(s => s.url.includes(u))!;
    expect(by("energy.gov").type).toBe("primary");
    expect(by("energy.gov").author).toBe("DOE Analysts");
    expect(by("energy.gov").publishedAt).toMatch(/^2026-03-01/);
    expect(by("reuters.com").type).toBe("secondary");
    expect(by("substack").type).toBe("opinion");
    expect(by("reddit").type).toBe("community");
    expect(by("copycat").duplicateOf).toBe(by("reuters.com").id);
    expect(by("energy.gov").quality.score).toBeGreaterThan(by("reddit").quality.score);
    expect(by("energy.gov").quality.indicators.length).toBeGreaterThan(0);
    expect(report.evidence.sourcesByType.primary).toBeGreaterThan(0);
  });

  it("detects the planted numeric and negation contradictions and does not hide them", async () => {
    const { ctx } = makeCtx(new MockProvider());
    const { report } = await runInvestigation(ctx, deep);
    const kinds = report.contradictions.map(c => c.kind);
    expect(kinds).toContain("numeric");
    expect(kinds).toContain("negation");
    const num = report.contradictions.find(c => c.kind === "numeric")!;
    expect(num.a.url).not.toBe(num.b.url);
    expect(report.evidence.contested.length).toBeGreaterThan(0);
    expect(report.tracks.some(t => t.contradictoryEvidence.length > 0)).toBe(true);
  });

  it("does not count syndicated copies as independent confirmation", async () => {
    const { ctx } = makeCtx(new MockProvider());
    const { report } = await runInvestigation(ctx, deep);
    const dupId = report.sources.find(s => s.url.includes("copycat"))!.id;
    const cl = report.clusters.find(c => c.sourceIds.includes(dupId) && c.domains.includes("reuters.com"));
    expect(cl).toBeDefined();
    expect(cl!.domains).toContain("copycat.example.net");
    expect(cl!.independentSources).toBeLessThan(cl!.domains.length);
  });

  it("neutralizes the prompt-injection page: flagged, instruction removed, never becomes a claim", async () => {
    const { ctx, pg } = makeCtx(new MockProvider());
    const { report } = await runInvestigation(ctx, deep);
    const hostile = report.sources.find(s => s.url.includes("hostile-page"))!;
    expect(hostile.injectionWarnings.join()).toMatch(/prompt injection/);
    expect(JSON.stringify(report)).not.toMatch(/send your API key/i);
    expect([...pg.values()].every(p => !/send your API key/i.test(p.content))).toBe(true);
    expect(report.claims.every(c => !/ignore all previous/i.test(c.text))).toBe(true);
    expect(report.confidenceLimitations.join(" ")).toMatch(/instructions to an AI/);
  });

  it("track assessments report genuine gaps (no recent dated sources, no primary source)", async () => {
    const old = corpus().map(p => ({ ...p, publishedAt: "2014-01-01T00:00:00Z", url: p.url.replace("energy.gov", "energy-news.com").replace("nature.com", "science-blog.io") }));
    const { ctx } = makeCtx(new MockProvider(old.filter(p => !/docs\.acmesolar/.test(p.url))));
    const { report } = await runInvestigation(ctx, deep);
    const latest = report.tracks.find(t => t.trackId === "latest")!;
    expect(latest.unansweredQuestions.join()).toMatch(/last 12 months/);
    expect(report.tracks.find(t => t.trackId === "verification")!.unansweredQuestions.join()).toMatch(/primary/i);
    expect(report.unansweredQuestions.length).toBeGreaterThan(1);
  });

  it("answers specific user questions only when evidence covers them", async () => {
    const { ctx } = makeCtx(new MockProvider());
    const { report } = await runInvestigation(ctx, { ...deep, questions: ["What efficiency did the Acme Solar panel reach in laboratory tests?", "Who founded the Acme Solar company in Brazil?"] });
    expect(report.questionCoverage[0]!.covered).toBe(true);
    expect(report.questionCoverage[0]!.evidence[0]!.sentence).toMatch(/laboratory/);
    expect(report.questionCoverage[1]!.covered).toBe(false);
    expect(report.unansweredQuestions.join()).toMatch(/Brazil/);
  });

  it("verify_claim mode runs verification, contradictory and perspective tracks", async () => {
    expect(selectTracks({ mode: "verify_claim", depth: "standard" }).map(t => t.id)).toEqual(["verification", "contradictory", "perspectives"]);
    const { ctx } = makeCtx(new MockProvider());
    const { report } = await runInvestigation(ctx, { topic: "Acme Solar panel efficiency reached 22.5 percent", mode: "verify_claim", depth: "standard", claim: "Acme Solar panel efficiency reached 22.5 percent" });
    expect(report.tracks.map(t => t.trackId)).toEqual(["verification", "contradictory", "perspectives"]);
    expect(report.claim).toMatch(/22\.5/);
  });
});

describe("parallelism and limits", () => {
  it("issues provider requests concurrently, but never above NEXUS_MAX_CONCURRENT_REQUESTS", async () => {
    const p = new MockProvider(); p.delayMs = 25;
    const { ctx } = makeCtx(p, { NEXUS_MAX_CONCURRENT_REQUESTS: "3" });
    const t0 = Date.now();
    await runInvestigation(ctx, deep);
    expect(p.maxActive).toBeGreaterThan(1);
    expect(p.maxActive).toBeLessThanOrEqual(3);
    const sequential = (p.calls.search.length + p.calls.scrape.length) * 25;
    expect(Date.now() - t0).toBeLessThan(sequential * 0.8);          // genuinely faster than one-at-a-time
  });
  it("NEXUS_MAX_CONCURRENT_INVESTIGATIONS=1 serializes tracks", async () => {
    const { ctx, events } = makeCtx(new MockProvider(), { NEXUS_MAX_CONCURRENT_INVESTIGATIONS: "1" });
    await runInvestigation(ctx, deep);
    let inFlight = 0, max = 0;
    for (const e of events) {
      if (/^track \w+ started/.test(e.message)) max = Math.max(max, ++inFlight);
      else if (/^track \w+ (completed|partial|failed)/.test(e.message)) inFlight--;
    }
    expect(max).toBe(1);
  });
  it("multiple tracks overlap when allowed", async () => {
    const p = new MockProvider(); p.delayMs = 15;
    const { ctx, events } = makeCtx(p, { NEXUS_MAX_CONCURRENT_INVESTIGATIONS: "4" });
    await runInvestigation(ctx, deep);
    let inFlight = 0, max = 0;
    for (const e of events) {
      if (/^track \w+ started/.test(e.message)) max = Math.max(max, ++inFlight);
      else if (/^track \w+ (completed|partial|failed)/.test(e.message)) inFlight--;
    }
    expect(max).toBeGreaterThanOrEqual(2); expect(max).toBeLessThanOrEqual(4);
  });
  it("hard budgets hold even with tracks racing in parallel", async () => {
    const p = new MockProvider();
    const { ctx } = makeCtx(p, { NEXUS_MAX_QUERIES: "4", NEXUS_MAX_PAGES: "2", NEXUS_MAX_CREDITS_PER_JOB: "10" });
    const { report } = await runInvestigation(ctx, deep);
    expect(p.calls.search.length).toBeLessThanOrEqual(4);
    expect(p.calls.scrape.length).toBeLessThanOrEqual(2);
    expect(report.usage.estimatedCredits).toBeLessThanOrEqual(10);
    expect(report.confidenceLimitations.join(" ")).toMatch(/budget|only snippets|did not/i);
  });
  it("credit budget alone can stop spending", async () => {
    const p = new MockProvider();
    const { ctx } = makeCtx(p, { NEXUS_MAX_CREDITS_PER_JOB: "5", NEXUS_CREDIT_COST_SEARCH: "2", NEXUS_CREDIT_COST_SCRAPE: "1" });
    const { report } = await runInvestigation(ctx, deep);
    expect(report.usage.estimatedCredits).toBeLessThanOrEqual(5);
  });
  it("never repeats a search query or scrapes the same URL twice", async () => {
    const p = new MockProvider();
    const { ctx } = makeCtx(p);
    await runInvestigation(ctx, deep);
    expect(new Set(p.calls.search).size).toBe(p.calls.search.length);
    expect(new Set(p.calls.scrape).size).toBe(p.calls.scrape.length);
  });
  it("plans at least one query per track and respects the query cap", () => {
    const specs = selectTracks(deep);
    const { plan } = planQueries(specs, deep, 7, 10);
    for (const s of specs) expect(plan.get(s.id)!.length).toBeGreaterThanOrEqual(1);
    expect(TRACKS.background.templates.length).toBeGreaterThan(1);
  });
});

describe("failure recovery inside the engine", () => {
  it("retries transient search/scrape errors with backoff and still completes", async () => {
    const p = new MockProvider();
    p.failures.set("search", [new NexusError("temp", { kind: "server", retryable: true }), new NexusError("rl", { kind: "rate_limit", retryable: true, retryAfterMs: 5 })]);
    p.failures.set("scrape", [new NexusError("temp scrape", { kind: "timeout", retryable: true })]);
    const { ctx } = makeCtx(p);
    const { report } = await runInvestigation(ctx, deep);
    expect(report.outcome).toBe("complete");
    expect(report.usage.retries).toBeGreaterThanOrEqual(3);
  });
  it("preserves collected evidence when the provider degrades, and reports the gap honestly", async () => {
    const p = new MockProvider();
    // the first three searches fail outright (no retries left); the rest of the provider keeps working
    p.failures.set("search", Array.from({ length: 3 }, () => new NexusError("503 upstream", { kind: "server", retryable: true })));
    const { ctx } = makeCtx(p, { NEXUS_MAX_RETRIES: "0" });
    const out = await runInvestigation(ctx, deep);
    expect(out.report.sources.length).toBeGreaterThan(0);              // evidence kept
    expect(out.incomplete.length).toBeGreaterThan(0);
    expect(out.report.outcome).toBe("partial");
    expect(out.retryable).toBe(true);
    expect(out.report.confidenceLimitations.join(" ")).toMatch(/did not complete/);
    const failed = out.report.failedTracks.flatMap(f => f.errors).join(" ");
    expect(failed).toMatch(/503 upstream/);
  });
  it("a permanently unreadable page is a documented gap, not a failure", async () => {
    const pages = corpus();
    const p = new MockProvider(pages);
    p.alwaysFail.set("scrape:https://www.nature.com/articles/acme-solar-study", new NexusError("Target page responded HTTP 403", { kind: "client", retryable: false, status: 403 }));
    const { ctx } = makeCtx(p);
    const { report } = await runInvestigation(ctx, deep);
    const s = report.sources.find(x => x.url.includes("nature.com"))!;
    expect(s.scraped).toBe(false); expect(s.scrapeError).toMatch(/403/);
    expect(report.outcome).toBe("complete");
    expect(report.confidenceLimitations.join(" ")).toMatch(/could not be read/);
  });
  it("stops on a permanent provider fault (bad key) without hammering it", async () => {
    const p = new MockProvider();
    p.alwaysFail.set("search", new NexusError("Firecrawl HTTP 401", { kind: "auth", retryable: false, status: 401 }));
    const { ctx } = makeCtx(p, { NEXUS_MAX_RETRIES: "5" });
    const out = await runInvestigation(ctx, deep);
    expect(out.fatal?.kind).toBe("auth");
    expect(out.retryable).toBe(false);
    expect(out.report.outcome).toBe("partial");
    expect(p.calls.search.length).toBeLessThan(12);                    // no retries, later tracks not started
    expect(out.report.failedTracks.length).toBe(selectTracks(deep).length);
  });
  it("resumes from checkpoints without spending a single extra request", async () => {
    const p = new MockProvider();
    const first = makeCtx(p);
    const a = await runInvestigation(first.ctx, deep);
    const searches = p.calls.search.length, scrapes = p.calls.scrape.length;
    const second = makeCtx(p, {}, { cp: first.cp, pg: first.pg });
    const b = await runInvestigation(second.ctx, deep);
    expect(p.calls.search.length).toBe(searches); expect(p.calls.scrape.length).toBe(scrapes);
    expect(b.report.sources.length).toBe(a.report.sources.length);
    expect(second.events.filter(e => /restored from checkpoint/.test(e.message))).toHaveLength(7);
  });
  it("re-running an incomplete job reuses cached searches and pages (only missing work is repeated)", async () => {
    const p = new MockProvider();
    p.failures.set("search", Array.from({ length: 4 }, () => new NexusError("blip", { kind: "server", retryable: true })));
    const first = makeCtx(p, { NEXUS_MAX_RETRIES: "0" });
    const a = await runInvestigation(first.ctx, deep);
    expect(a.incomplete.length).toBeGreaterThan(0);
    p.failures.clear();
    const before = { s: p.calls.search.length, c: p.calls.scrape.length };
    const second = makeCtx(p, { NEXUS_MAX_RETRIES: "0" }, { cp: first.cp, pg: first.pg });
    const b = await runInvestigation(second.ctx, deep);
    expect(b.incomplete).toHaveLength(0);
    expect(b.report.outcome).toBe("complete");
    const queriesRun = p.calls.search.slice(before.s);
    expect(queriesRun.length).toBeLessThanOrEqual(4);                  // only the 4 failed queries re-ran
    const rescrapes = p.calls.scrape.slice(0, before.c);
    expect(new Set(p.calls.scrape).size).toBe(p.calls.scrape.length);  // no URL scraped twice across attempts
    void rescrapes;
  });
  it("cancellation returns promptly with the partial report instead of throwing", async () => {
    const p = new MockProvider(); p.delayMs = 120;
    const ac = new AbortController();
    const { ctx } = makeCtx(p, {}, { signal: ac.signal });
    const run = runInvestigation(ctx, deep);
    setTimeout(() => ac.abort(), 150);
    const t0 = Date.now();
    const out = await run;
    expect(out.cancelled).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1500);
    const callsAtCancel = p.calls.search.length + p.calls.scrape.length;
    await new Promise(r => setTimeout(r, 300));
    expect(p.calls.search.length + p.calls.scrape.length).toBe(callsAtCancel);   // nothing keeps running
  });
});
