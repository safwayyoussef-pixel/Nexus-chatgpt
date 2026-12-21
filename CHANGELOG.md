# Changelog

## 3.0.0

### Platform
- Packaged for **ChatGPT and Codex** using the current portable Agent Plugins layout (`plugin.json`, `mcp.json`, `skills/`), validated by a new archive validator. Codex/ChatGPT-desktop package bundles a stdio server; ChatGPT web/mobile package binds to a hosted HTTPS server via `.app.json`. No Claude packaging, no `.agent-plugin/`, no legacy `.codex-plugin/`.
- Server is bundled to a single file (no `npm install` for users); uses built-in `node:sqlite` (Node ≥ 22.13), so no native modules.
- New hosted transport: stateless streamable HTTP with token auth, Origin allow-list, rate limit, body cap.

### Research engine
- **Fixed:** Firecrawl **v2** search responses (`data.web[]`) were parsed as a flat array in v2 — live searches would have returned nothing. Both shapes are now handled.
- **Fixed:** `www.` stripping regex was double-escaped and never matched; domains were misclassified/duplicated.
- 7 independent, parallel tracks with per-track findings, claims, supporting/contradictory evidence, unanswered questions and confidence limitations (v2 had 2-query tracks with a fixed index mapping that broke for other query counts).
- Query expansion with cross-track de-duplication; relevance scoring; domain-diverse page selection; credit-aware scraping; publication dates/authors; source typing and quality indicators.
- Claim extraction, clustering, independent-source counting, numeric and negation contradiction screening, near-duplicate (syndication) detection, user-question coverage.
- Untrusted-content sanitizer (prompt-injection lines, invisible characters, hidden HTML).

### Jobs and recovery
- Status set now includes **`waiting`**; checkpoints, leases + heartbeats, crash recovery, graceful shutdown hand-off, cancellation that preserves evidence, resume (`nexus_retry_job`), idempotent submission and reuse of completed jobs.
- Retry with exponential backoff + jitter + `Retry-After`; circuit breaker; provider fallback chain; budget refunds for unbilled failures; permanent errors never retried.
- v2 databases are migrated (history and saved reports imported).

### Tools
- Kept all v2 tools/parameters (`nexus_start_research`, `_get_job`, `_list_jobs`, `_cancel_job`, `_read_report`, `_save_synthesis`, `_health`). `nexus_read_report` now returns a bounded **overview** by default (v2 returned the whole report); other views via `view`.
- New: `nexus_verify_claim`, `nexus_retry_job`, `nexus_search`, `nexus_scrape`, `nexus_create_deliverable`, `nexus_list_deliverables`, `nexus_create_task_plan`, `nexus_get_task_plan`, `nexus_update_task_step`. Synthesis findings may be objects with status/confidence/citations; citations are checked against collected evidence.
- Deliverables: md/html/docx/csv/json/jsonl/zip, verified on disk.

### Skills
- Six detailed skills (deep-research, investigation, job-management, report-generation, verification, task-execution).

### Security
- Secret redaction everywhere, stderr-only logging, key never returned, private-network URL guard, CSV injection and HTML escaping, path validation, 0600/0700 permissions.

### Known gaps
See README "Known limitations".

## 2.x
Initial MCP server with SQLite job queue and Firecrawl research (starter).
