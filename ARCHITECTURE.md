# Nexus architecture

One engine, two integration surfaces. All behavior lives in the shared core; the integrations are thin.

```
 ChatGPT desktop / Codex ──stdio──┐
                                  ├─►  MCP server (16 tools)  ─►  Core
 ChatGPT web / mobile ─HTTPS/HTTP─┘     integrations/mcp/server.ts
                                                       │
   ┌───────────────────────────────────────────────────┴───────────────────────────────┐
   │ jobs/       JobStore (SQLite) · JobManager (leases, heartbeat, retry, cancel)        │
   │ agents/     tracks · orchestrator (parallel) · trackRunner · budget · task plans     │
   │ research/   provider iface · Firecrawl · queries · scoring · claims · compare · sanitize │
   │ recovery/   retry/backoff · circuit breaker · provider fallback chain                │
   │ reports/    report builder · synthesis (citation check) · Markdown renderer          │
   │ deliverables/ md/html/docx/csv/json/zip generators with on-disk verification         │
   └───────────────────────────────────────────────────────────────────────────────────┘
```

Repository layout (adapted from the suggested one: `core/`, `integrations/` as in the brief; `research/`, `agents/`, `jobs/`, `recovery/`, `reports/` unchanged; `deliverables/` added; `validation/` holds the archive validator):

```
src/core/            config, logger, secrets/redaction, errors, util, app wiring
src/research/        providers (Firecrawl), text/URL utilities, sanitizer, source typing, claims, comparison
src/agents/          7 research tracks, orchestrator, track runner, budget, task planner
src/jobs/            SQLite store, job manager
src/recovery/        retry, circuit breaker, provider chain
src/reports/         report model/builder, synthesis, renderer
src/deliverables/    file generation
src/integrations/    mcp/server.ts (tools), stdio.ts, http.ts, cli.ts
skills/              six SKILL.md files            validation/  zip.mjs, validate-archive.mjs
scripts/             build, package, installers    tests/       vitest suite + smoke.mjs
```

## Research pipeline (per job)

1. **Plan.** `depth` or explicit `tracks` select tracks; query/page budgets are allocated by track weight; each track expands templates (question→keyword form, `{year}`, focus terms) and queries are de-duplicated *across* tracks (near-duplicates by token Jaccard ≥ 0.75).
2. **Run tracks in parallel** (`NEXUS_MAX_CONCURRENT_INVESTIGATIONS`), with provider requests bounded by a per-job semaphore (`NEXUS_MAX_CONCURRENT_REQUESTS`). Every call first checks a persistent cache (search results by query hash; pages by source id), then reserves budget **synchronously** (so racing tracks cannot overspend), then calls the provider through retry + circuit breaker + fallback chain.
3. **Per track:** search → URL-normalize and dedupe → score relevance (term coverage, title/snippet weighted) → classify source (primary/secondary/opinion/community/unknown) → choose pages to read (relevance floor, ≤2 per registrable domain, pages another track is already fetching are shared for free) → scrape → **sanitize** (invisible chars, comments/scripts, instruction-like lines removed and flagged) → extract metadata (author, dates) → quality indicators → extract claims (verbatim sentences) → per-track clustering and contradiction screening → assess track-specific gaps (e.g. no dated source in 12 months; no primary source).
4. **Checkpoint** each completed track (`track:<id>`); partial tracks are stored separately.
5. **Merge into a report:** union of sources (dedupe, tracks/queries merged), near-duplicate marking (content hash, bottom-k shingle sketch, title+snippet), claim dedupe (same sentence from the same page found by several tracks counts once), global clustering and contradictions (ignoring mirrored pages), evidence grouping, question coverage, limitations, usage.

Each track returns exactly: `findings`, `importantClaims`, `supportingEvidence`, `contradictoryEvidence`, `sourceUrls`, `unansweredQuestions`, `confidenceLimitations` (plus queries, status, errors, usage).

### What the analysis can and cannot do
Source typing, quality indicators, claim extraction, clustering and contradiction detection are **lexical heuristics**: host/path patterns, term overlap, number/negation comparison. They are deliberately conservative (contradiction confidence never exceeds "medium") and always carry both passages and URLs so the assistant can read them. They do not understand meaning, other languages are weaker, and "corroborated" means *multiple independent domains*, never *true*.

## Job system

`jobs` (status CHECK-constrained to the six statuses), `job_events` (history/diagnostics), `checkpoints`, `pages` (sanitized full text for resume and retrieval), `reports` (+ synthesis), `tasks`, `deliverables`. WAL mode, 0600 file permissions.

- **Claiming:** `BEGIN IMMEDIATE` select-and-update gives each job to exactly one worker, even across processes sharing the DB. A claim sets a lease; a heartbeat renews it; a job whose lease expired (crashed worker) is re-claimed and resumed from checkpoints.
- **Duplicate prevention:** an idempotency key (normalized topic/depth/tracks/focus/questions) returns an *active* identical job, or a *recently completed complete* one (`NEXUS_REUSE_COMPLETED_HOURS`), unless `force_new`.
- **Cancellation:** queued/waiting → cancelled immediately; running → flag + `AbortController` (in-flight HTTP aborts); the worker saves evidence gathered so far and ends `cancelled`.
- **Retry semantics:** transient provider failure leaves tracks `partial`; the job goes to **`waiting`** with exponential backoff (`NEXUS_JOB_RETRY_BASE_DELAY_MS`), then resumes only missing work. Attempts exhausted: with evidence → `completed` + `outcome: "partial"`; without → `failed` (`no_evidence`). Permanent faults (`auth`, `config`) → `failed` at once; the provider circuit is *not* tripped by such faults so fixing the key and retrying works immediately.
- **Where jobs run:** inside the Nexus process. Local (stdio): only while the host keeps the process alive; shutdown releases leases (no attempt burned) and the next start resumes. Hosted (HTTP): independent of chat sessions while the server runs. A ZIP alone is never a service.

## Failure recovery

`classifyError` → kind + retryable. `withRetry`: exponential backoff, full jitter, `Retry-After` honored (capped), abortable, gives up on permanent errors. `CircuitBreaker` per provider (default 8 consecutive transient failures → open 15 s → half-open probe). `ProviderChain` tries configured providers in order (add a provider by implementing `ResearchProvider` and listing it in `createApp`). Budgets are refunded for unbilled retryable failures. Nothing is ever reported as successful when it was not: failed pages carry `scrapeError`, incomplete tracks are listed in the report, `outcome` is `partial`, and tools return structured `isError` results with `code`, `message`, `hint`.

## Security

Env-only secrets (+ `~/.nexus/.env` mode 600); redaction on logger, errors and tool output; stderr-only logging in stdio mode; URL SSRF guard; HTTP: token (header or path), constant-time compare, Origin allow-list, rate limit, body cap, loopback default, refusal to bind publicly without a token; CSV formula-injection neutralization; HTML output escaped with a strict CSP; project-file paths validated; atomic writes; files re-read and verified; archive validator rejects secrets/`.env`/DBs/symlinks/path traversal.

## MCP specifics

Tools carry `readOnlyHint`/`destructiveHint`/`idempotentHint`/`openWorldHint` (read-only tools skip confirmations in clients that honor them). The HTTP transport is stateless streamable HTTP with JSON responses (state lives in SQLite), one `McpServer` per request.
