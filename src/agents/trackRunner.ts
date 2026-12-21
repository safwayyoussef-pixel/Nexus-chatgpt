import { classifyError, withRetry } from "../recovery/retry.js";
import { NexusError, errorMessage, isCancelled } from "../core/errors.js";
import { redact } from "../core/secrets.js";
import { sha256, throwIfAborted, truncate } from "../core/util.js";
import { emptyUsage } from "./budget.js";
import type { ResearchContext, StoredPage } from "./context.js";
import type { TrackSpec } from "./tracks.js";
import { compareClaims } from "../research/compare.js";
import { extractClaims } from "../research/claims.js";
import { queryTerms, relevance, selectForScrape } from "../research/scoring.js";
import { sanitizeInline, sanitizeUntrusted } from "../research/sanitize.js";
import { assessQuality, classifySource } from "../research/sourceMeta.js";
import { splitSentences, contentTokens } from "../research/text.js";
import { hostname, isScrapableUrl, normalizeUrl, shingles } from "../research/urls.js";
import type { Claim, QueryOutcome, ReportInput, SearchHit, Source, TrackResult } from "../research/types.js";

export const sourceIdFor = (url: string) => "s" + sha256(normalizeUrl(url)).slice(0, 8);

/** Most relevant sentences, in document order, as a bounded excerpt. */
export function makeExcerpt(text: string, terms: string[], maxChars = 900): string {
  const sentences = splitSentences(text);
  if (!sentences.length) return truncate(text.replace(/\s+/g, " ").trim(), Math.min(600, maxChars));
  const scored = sentences.map((s, i) => {
    const t = new Set(contentTokens(s));
    let hit = 0;
    for (const term of terms) if (t.has(term)) hit++;
    return { s, i, score: (terms.length ? hit / terms.length : 0.5) + (i < 3 ? 0.1 : 0) };
  }).sort((a, b) => b.score - a.score);
  const chosen: typeof scored = [];
  let len = 0;
  for (const c of scored) {
    if (len + c.s.length > maxChars) continue;
    chosen.push(c); len += c.s.length + 1;
    if (chosen.length >= 5) break;
  }
  return chosen.sort((a, b) => a.i - b.i).map(c => c.s).join(" ");
}

/** Bottom-k sketch of 4-word shingles for approximate Jaccard (near-duplicate detection). */
export function sketchOf(text: string, k = 48): number[] {
  const hashes: number[] = [];
  for (const sh of shingles(text, 4, 2000)) hashes.push(parseInt(sha256(sh).slice(0, 8), 16));
  return hashes.sort((a, b) => a - b).slice(0, k);
}

async function cachedSearch(ctx: ResearchContext, spec: TrackSpec, query: string, limit: number, usage: ReturnType<typeof emptyUsage>): Promise<{ hits: SearchHit[]; outcome: QueryOutcome }> {
  const key = "q:" + sha256(`${query}|${spec.recency ?? ""}|${limit}`).slice(0, 24);
  const cached = ctx.checkpoints.get<SearchHit[]>(key);
  if (cached) {
    ctx.budget.noteCached(); usage.cachedHits++;
    return { hits: cached, outcome: { query, hits: cached.length, cached: true, retries: 0 } };
  }
  ctx.budget.reserveSearch();            // throws a budget error if exhausted
  usage.searches++; usage.estimatedCredits += ctx.config.creditCostSearch;
  let retries = 0;
  let value: Awaited<ReturnType<typeof ctx.chain.search>>;
  try {
    ({ value } = await ctx.requestSem.run(() => withRetry(
      () => ctx.chain.search(query, { limit, signal: ctx.signal, ...(spec.recency ? { recency: spec.recency } : {}) }),
      {
        maxRetries: ctx.config.maxRetries, baseDelayMs: ctx.config.retryBaseDelayMs, maxDelayMs: ctx.config.retryMaxDelayMs, signal: ctx.signal,
        onRetry: i => { retries++; usage.retries++; ctx.budget.noteRetry(); ctx.event("warn", `search retry ${i.attempt} in ${i.delayMs}ms (${i.error.kind})`, { query }); },
      },
    )));
  } catch (err) {
    if (isCancelled(err) || classifyError(err).retryable) { ctx.budget.refundSearch(); usage.searches = Math.max(0, usage.searches - 1); usage.estimatedCredits = Math.max(0, usage.estimatedCredits - ctx.config.creditCostSearch); }
    throw err;
  }
  ctx.checkpoints.set(key, value.hits);
  return { hits: value.hits, outcome: { query, hits: value.hits.length, cached: false, retries, provider: value.provider, fallbackUsed: value.fallbackUsed } };
}

async function fetchPage(ctx: ResearchContext, source: Source, usage: ReturnType<typeof emptyUsage>): Promise<StoredPage | { error: Error }> {
  const existing = ctx.pages.get(source.id);
  if (existing) { ctx.budget.noteCached(); usage.cachedHits++; return existing; }
  const pending = ctx.inflight.get(source.id);
  if (pending) return pending;
  const p = (async (): Promise<StoredPage | { error: Error }> => {
    let reserved = false;
    try {
      ctx.budget.reserveScrape();
      reserved = true;
      usage.scrapes++; usage.estimatedCredits += ctx.config.creditCostScrape;
      const { value } = await ctx.requestSem.run(() => withRetry(
        () => ctx.chain.scrape(source.url, { maxChars: ctx.config.maxPageChars * 2, signal: ctx.signal }),
        {
          maxRetries: Math.min(ctx.config.maxRetries, 2), baseDelayMs: ctx.config.retryBaseDelayMs, maxDelayMs: ctx.config.retryMaxDelayMs, signal: ctx.signal,
          onRetry: i => { usage.retries++; ctx.budget.noteRetry(); ctx.event("warn", `scrape retry ${i.attempt} (${i.error.kind})`, { url: source.url }); },
        },
      ));
      const page = value.page;
      const clean = sanitizeUntrusted(page.markdown, ctx.config.maxPageChars);
      const stored: StoredPage = {
        sourceId: source.id, url: source.url, content: clean.text, warnings: clean.warnings, provider: value.provider, fetchedAt: new Date(ctx.now()).toISOString(),
        ...(page.title ? { title: sanitizeInline(page.title, 200).text } : {}),
        ...(page.author ? { author: sanitizeInline(page.author, 120).text } : {}),
        ...(page.publishedAt ? { publishedAt: page.publishedAt } : {}),
        ...(page.modifiedAt ? { modifiedAt: page.modifiedAt } : {}),
        ...(page.siteName ? { siteName: sanitizeInline(page.siteName, 120).text } : {}),
        ...(page.language ? { language: page.language } : {}),
        ...(page.finalUrl ? { finalUrl: page.finalUrl } : {}),
      };
      ctx.pages.put(stored);
      return stored;
    } catch (err) {
      if (reserved && (isCancelled(err) || classifyError(err).retryable)) { ctx.budget.refundScrape(); usage.scrapes = Math.max(0, usage.scrapes - 1); usage.estimatedCredits = Math.max(0, usage.estimatedCredits - ctx.config.creditCostScrape); }
      return { error: err instanceof Error ? err : new Error(String(err)) };
    }
  })();
  ctx.inflight.set(source.id, p);
  try { return await p; } finally { ctx.inflight.delete(source.id); }
}

export async function runTrack(ctx: ResearchContext, spec: TrackSpec, input: ReportInput, queries: string[], pageAllotment: number): Promise<TrackResult> {
  const started = ctx.now();
  const usage = emptyUsage();
  const terms = queryTerms(input.topic);
  const outcomes: QueryOutcome[] = [];
  const errors: string[] = [];
  const limitations: string[] = [];
  let retryableErrors = 0;
  let fatal: TrackResult["fatal"];
  const recordError = (what: string, err: unknown) => {
    const c = classifyError(err);
    const msg = redact(errorMessage(err));
    errors.push(`${what}: ${msg}`);
    if (c.retryable) retryableErrors++;
    if ((c.kind === "auth" || c.kind === "config") && !fatal) fatal = { kind: c.kind, message: msg };
    return c;
  };

  // ---- 1. search (bounded parallelism via ctx.requestSem) ----
  const hitsByQuery = await Promise.all(queries.map(async q => {
    try {
      throwIfAborted(ctx.signal);
      const r = await cachedSearch(ctx, spec, q, ctx.config.maxResultsPerQuery, usage);
      outcomes.push(r.outcome);
      return { q, hits: r.hits };
    } catch (err) {
      if (isCancelled(err)) throw err;
      const c = recordError(`search "${truncate(q, 60)}"`, err);
      usage.failures++; ctx.budget.noteFailure();
      if (c.kind === "budget") limitations.push("Search budget was exhausted before every planned query ran.");
      outcomes.push({ query: q, hits: 0, cached: false, retries: 0, error: redact(errorMessage(err)) });
      return { q, hits: [] as SearchHit[] };
    }
  }));

  // ---- 2. dedupe + score ----
  const byUrl = new Map<string, Source>();
  for (const { q, hits } of hitsByQuery) {
    for (const h of hits) {
      const norm = normalizeUrl(h.url);
      const existing = byUrl.get(norm);
      if (existing) { if (!existing.queries.includes(q)) existing.queries.push(q); continue; }
      const title = sanitizeInline(h.title, 200), snippet = sanitizeInline(h.snippet, 600);
      const cls = classifySource(h.url);
      byUrl.set(norm, {
        id: sourceIdFor(h.url), url: h.url, domain: hostname(h.url), title: title.text, snippet: snippet.text,
        type: cls.type, typeReason: cls.reason, quality: assessQuality({ url: h.url, type: cls.type, publishedAt: h.publishedAt, scraped: false }),
        relevance: relevance(terms, { title: title.text, snippet: snippet.text }, h.position),
        ...(h.publishedAt ? { publishedAt: h.publishedAt } : {}),
        tracks: [spec.id], queries: [q], scraped: false, injectionWarnings: [...new Set([...title.warnings, ...snippet.warnings])], provider: h.provider,
      });
    }
  }
  const sources = [...byUrl.values()];

  // ---- 3. choose and scrape pages (credit-aware) ----
  const sourceById = new Map(sources.map(s => [s.id, s]));
  const chosen = selectForScrape(
    sources.filter(s => isScrapableUrl(s.url)).map(s => ({ url: s.url, id: s.id, relevance: s.relevance, quality: s.quality.score, tracks: 1 })),
    pageAllotment * 2, { minRelevance: 0.2, maxPerDomain: 2 },
  );
  let freshScrapes = 0;
  const toFetch: Source[] = [];
  for (const c of chosen) {
    const s = sourceById.get(c.id)!;
    const isCached = Boolean(ctx.pages.get(s.id)) || ctx.inflight.has(s.id);   // another track already has it: share, don't spend allotment
    if (isCached) toFetch.push(s);
    else if (freshScrapes < pageAllotment && ctx.budget.canScrape()) { toFetch.push(s); freshScrapes++; }
  }
  if (pageAllotment > 0 && chosen.length > 0 && freshScrapes < Math.min(pageAllotment, chosen.length) && !ctx.budget.canScrape()) {
    limitations.push("Page/credit budget ran out; some relevant pages were not read in full (only snippets).");
  }
  const texts = new Map<string, string>();
  await Promise.all(toFetch.map(async s => {
    throwIfAborted(ctx.signal);
    const r = await fetchPage(ctx, s, usage);
    if ("error" in r) {
      if (isCancelled(r.error)) throw r.error;
      const c = recordError(`scrape ${s.domain}`, r.error);
      usage.failures++; ctx.budget.noteFailure();
      s.scrapeError = redact(errorMessage(r.error));
      if (c.kind === "budget") limitations.push("Page/credit budget ran out during scraping.");
      return;
    }
    s.scraped = true;
    s.provider = r.provider;
    s.contentChars = r.content.length;
    s.contentHash = sha256(r.content).slice(0, 16);
    s.excerpt = makeExcerpt(r.content, terms);
    s.sketch = sketchOf(r.content);
    if (r.title) s.title = r.title;
    if (r.author) s.author = r.author;
    if (r.publishedAt) s.publishedAt = r.publishedAt;
    if (r.modifiedAt) s.modifiedAt = r.modifiedAt;
    if (r.siteName) s.siteName = r.siteName;
    if (r.language) s.language = r.language;
    if (r.warnings.length) s.injectionWarnings = [...new Set([...s.injectionWarnings, ...r.warnings])];
    s.relevance = relevance(terms, { title: s.title, snippet: s.snippet, body: r.content });
    s.quality = assessQuality({ url: s.url, type: s.type, author: s.author, publishedAt: s.publishedAt, contentChars: s.contentChars, scraped: true, now: ctx.now() });
    texts.set(s.id, r.content);
  }));

  // ---- 4. claims ----
  const claims: Claim[] = [];
  for (const s of sources) {
    const text = texts.get(s.id);
    if (!text) continue;
    extractClaims(terms, { id: s.id, url: s.url, domain: s.domain, trackId: spec.id, text }, 6).forEach(c => {
      claims.push({ ...c, id: "k" + sha256(`${spec.id}|${s.id}|${c.text}`).slice(0, 8) });
    });
  }

  // ---- 5. per-track comparison and structured output ----
  const cmp = compareClaims(claims, sources);
  const srcMap = new Map(sources.map(s => [s.id, s]));
  const supportingEvidence = cmp.clusters
    .filter(c => c.status !== "contested")
    .sort((a, b) => b.independentSources - a.independentSources || b.claimIds.length - a.claimIds.length)
    .slice(0, 8)
    .map(c => ({ clusterId: c.id, claim: c.representative, status: c.status, sources: c.sourceIds.map(id => ({ sourceId: id, url: srcMap.get(id)?.url ?? "", type: srcMap.get(id)!.type })) }));

  const ranked = [...sources].sort((a, b) => (b.relevance * 0.6 + b.quality.score * 0.4) - (a.relevance * 0.6 + a.quality.score * 0.4));
  const findings = ranked.slice(0, 8).map(s => ({
    sourceId: s.id, url: s.url, title: s.title, type: s.type,
    summary: truncate(s.excerpt ? splitSentences(s.excerpt).slice(0, 2).join(" ") || s.excerpt : s.snippet, 420),
  }));

  const assessed = spec.assess(sources, claims, ctx.now());
  if (outcomes.some(o => o.fallbackUsed)) limitations.push("A fallback research provider was used for some requests; coverage may differ.");
  const scrapeFails = sources.filter(s => s.scrapeError).length;
  if (scrapeFails) limitations.push(`${scrapeFails} selected page(s) could not be read; their snippets are the only evidence from those sources.`);
  const flagged = sources.filter(s => s.injectionWarnings.length);
  if (flagged.length) limitations.push(`${flagged.length} source(s) contained text that looked like instructions to an AI (removed). Treat those sources with extra suspicion.`);
  if (cmp.clusters.length && cmp.clusters.every(c => c.status === "single-source")) limitations.push("No claim in this track was independently confirmed by a second publisher.");
  if (!sources.length) limitations.push("The track returned no sources.");

  const anyHits = sources.length > 0;
  const status: TrackResult["status"] = !anyHits && errors.length ? "failed" : retryableErrors > 0 ? "partial" : "completed";
  void NexusError;

  return {
    trackId: spec.id, name: spec.name, objective: spec.objective, status, queries: outcomes, findings,
    importantClaims: [...claims].sort((a, b) => b.score - a.score).slice(0, 8),
    supportingEvidence, contradictoryEvidence: cmp.contradictions,
    sourceUrls: sources.map(s => s.url),
    unansweredQuestions: assessed.unanswered,
    confidenceLimitations: [...new Set([...assessed.limitations, ...limitations])],
    errors, usage, durationMs: ctx.now() - started, retryableErrors, ...(fatal ? { fatal } : {}),
    sources: sources.map(s => ({ ...s })), claims,
  };
}
