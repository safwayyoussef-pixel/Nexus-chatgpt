import { isCancelled } from "../core/errors.js";
import { Semaphore } from "../core/util.js";
import { dedupeQueries, expandQueries } from "../research/queryExpansion.js";
import { buildReport } from "../reports/builder.js";
import type { ResearchReport } from "../reports/types.js";
import type { ReportInput, TrackResult } from "../research/types.js";
import type { ResearchContext } from "./context.js";
import { allocate, selectTracks, type TrackSpec } from "./tracks.js";
import { runTrack } from "./trackRunner.js";

export interface InvestigationOutcome {
  report: ResearchReport;
  results: TrackResult[];
  /** Tracks that are not "completed" and could be re-run by a later attempt. */
  incomplete: string[];
  fatal?: { kind: string; message: string; trackId: string };
  /** True if at least one incomplete track failed with a retryable error (worth another attempt). */
  retryable: boolean;
  /** True when the job was cancelled mid-run; `report` then holds whatever evidence was already gathered. */
  cancelled: boolean;
}

export function planQueries(specs: TrackSpec[], input: ReportInput, maxQueries: number, maxPages: number) {
  const allot = allocate(specs, maxQueries, maxPages);
  const seen: string[] = [];
  const plan = new Map<string, string[]>();
  for (const s of specs) {
    const raw = expandQueries({ topic: input.topic, templates: s.templates, focus: input.focus ?? [] }, allot.get(s.id)!.queries);
    const fresh = dedupeQueries([...seen, ...raw]).slice(seen.length);       // drop queries another track already runs
    const own = raw.filter(q => fresh.includes(q));
    const final = own.length ? own : raw.slice(0, 1);                         // every track keeps at least one query
    plan.set(s.id, final);
    seen.push(...final);
  }
  return { plan, allot };
}

/**
 * Run independent research tracks in parallel (bounded), checkpointing each completed track so a retry or a
 * restart resumes instead of repeating work. Always returns a report built from whatever evidence exists.
 */
export async function runInvestigation(
  ctx: ResearchContext,
  input: ReportInput,
  onProgress: (pct: number, phase: string) => void = () => {},
): Promise<InvestigationOutcome> {
  const specs = selectTracks(input);
  const { plan, allot } = planQueries(specs, input, ctx.config.maxQueriesPerJob, ctx.config.maxPagesPerJob);
  const results = new Map<string, TrackResult>();
  const sem = new Semaphore(ctx.config.maxConcurrentInvestigations);
  let finished = 0;
  const total = specs.length;
  const stopFlag = new AbortController();                              // aborts remaining tracks on a permanent provider fault
  let fatal: InvestigationOutcome["fatal"];

  // restore completed tracks
  for (const s of specs) {
    const done = ctx.checkpoints.get<TrackResult>(`track:${s.id}`);
    if (done && done.status === "completed") {
      results.set(s.id, done); finished++;
      ctx.event("info", `track ${s.id} restored from checkpoint`);
    }
  }
  onProgress(5 + Math.round((85 * finished) / total), "researching");

  const pending = specs.filter(s => !results.has(s.id));
  let cancelledErr: unknown;
  await Promise.all(pending.map(spec => sem.run(async () => {
    if (stopFlag.signal.aborted || ctx.signal.aborted) return;
    ctx.event("info", `track ${spec.id} started`, { queries: plan.get(spec.id)!.length });
    try {
      const r = await runTrack(ctx, spec, input, plan.get(spec.id)!, allot.get(spec.id)!.pages);
      results.set(spec.id, r);
      if (r.status === "completed") ctx.checkpoints.set(`track:${spec.id}`, r);
      else ctx.checkpoints.set(`partial:${spec.id}`, r);
      if (r.fatal && !fatal) { fatal = { ...r.fatal, trackId: spec.id }; stopFlag.abort(); }
      ctx.event(r.status === "completed" ? "info" : "warn", `track ${spec.id} ${r.status}`, { sources: r.sources.length, claims: r.claims.length, errors: r.errors.length });
    } catch (err) {
      if (isCancelled(err)) { cancelledErr = err; return; }
      ctx.event("error", `track ${spec.id} crashed`, { error: String((err as Error)?.message ?? err) });
      results.set(spec.id, {
        trackId: spec.id, name: spec.name, objective: spec.objective, status: "failed", queries: [], findings: [], importantClaims: [],
        supportingEvidence: [], contradictoryEvidence: [], sourceUrls: [], unansweredQuestions: [], confidenceLimitations: ["Track crashed unexpectedly."],
        errors: [String((err as Error)?.message ?? err)], usage: { searches: 0, scrapes: 0, retries: 0, failures: 1, estimatedCredits: 0, cachedHits: 0 },
        durationMs: 0, retryableErrors: 0, sources: [], claims: [],
      });
    } finally {
      finished++;
      onProgress(5 + Math.round((85 * Math.min(finished, total)) / total), "researching");
    }
  })));

  // Tracks skipped because of a fatal fault or cancellation: surface them honestly as failed/absent.
  for (const s of specs) {
    if (!results.has(s.id) && !cancelledErr) {
      results.set(s.id, {
        trackId: s.id, name: s.name, objective: s.objective, status: "failed", queries: [], findings: [], importantClaims: [],
        supportingEvidence: [], contradictoryEvidence: [], sourceUrls: [], unansweredQuestions: [],
        confidenceLimitations: ["Track was not run because the research provider reported a permanent fault."],
        errors: [fatal?.message ?? "not run"], usage: { searches: 0, scrapes: 0, retries: 0, failures: 0, estimatedCredits: 0, cachedHits: 0 },
        durationMs: 0, retryableErrors: 0, sources: [], claims: [],
      });
    }
  }
  if (cancelledErr) {
    // Preserve evidence gathered before cancellation: completed checkpoints plus any partial tracks.
    for (const s of specs) {
      if (!results.has(s.id)) {
        const part = ctx.checkpoints.get<TrackResult>(`partial:${s.id}`);
        if (part) results.set(s.id, part);
      }
    }
  }
  onProgress(92, "synthesizing evidence");
  const ordered = specs.map(s => results.get(s.id)).filter((r): r is TrackResult => Boolean(r));
  const report = buildReport(input, ordered, { getText: id => ctx.pages.get(id)?.content, now: new Date(ctx.now()) });
  const incomplete = ordered.filter(r => r.status !== "completed").map(r => r.trackId);
  const retryable = ordered.some(r => r.status !== "completed" && r.retryableErrors > 0) && !fatal;
  return { report, results: ordered, incomplete, ...(fatal ? { fatal } : {}), retryable, cancelled: Boolean(cancelledErr) };
}
