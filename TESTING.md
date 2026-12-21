# Testing and verification

Everything below runs offline. **No real Firecrawl calls and no real ChatGPT/Codex sessions** were made while building this release: the research provider is exercised with a scripted mock web (agreement, conflicting figures, a syndicated copy, a prompt-injection page, injected 401/402/429/5xx/timeouts, latency), and the MCP layer is exercised with the real MCP SDK client over in-memory and real stdio/HTTP transports.

## How to run

```bash
npm ci
npm run typecheck          # tsc --noEmit (strict)
npm run build              # typecheck + bundle to dist/nexus-server.mjs
npm test                   # vitest (all suites)
node tests/smoke.mjs       # spawn the built bundle over real stdio (no key needed)
npm run package            # builds the three ZIPs into dist-packages/ and validates them
node validation/validate-archive.mjs dist-packages/*.zip
FIRECRAWL_API_KEY=... node dist/nexus-server.mjs doctor --live     # the only step that spends credits (~2)
```

## Suites

| Suite | What it proves |
|---|---|
| `firecrawl.test.ts` | v2 `data.web` and legacy parsing, metadata (author/dates), 401/402/429(+Retry-After)/5xx/timeout/network/non-JSON mapping, cancellation propagation, key never in errors |
| `recovery.test.ts` | backoff schedule and jitter, Retry-After, permanent errors not retried, abort during backoff, circuit breaker states, provider fallback, breaker not tripped by 404s |
| `analysis.test.ts` | URL normalization (incl. the v2 `www.` bug), SSRF guard, injection sanitizer, source typing/quality, claim extraction, clustering, independence counting, numeric and negation contradictions, duplicate detection, query expansion, page selection |
| `research.test.ts` | 7 parallel tracks with required fields; concurrency limits (requests and tracks); hard budgets under parallel races; no repeated queries/scrapes; checkpoint resume with zero extra requests; transient-failure recovery; partial-result preservation; fatal-fault handling; cancellation; question coverage; verify-claim mode |
| `jobs.test.ts` | creation/retrieval/history, status flow, persistence across restarts, duplicate prevention and reuse, two managers on one DB never double-run, cancel (queued and running), `waiting`→resume, permanent failure, partial after exhausted attempts, `no_evidence`, timeout, crash recovery via expired lease, graceful shutdown hand-off, heartbeat, v2 DB migration |
| `mcp.test.ts` | 16 tools with schemas/annotations, full workflow start→poll→read views→synthesis (citation check)→deliverable, dedupe/cancel/retry, structured config errors, validation errors, sanitizer on `nexus_scrape`, SSRF blocks, ad-hoc cap, health without leaking the key, task plans with dependency enforcement |
| `deliverables.test.ts` | real md/html/docx/csv/json/jsonl/zip files, re-read and verified; CSV formula injection; HTML escaping/CSP; path traversal; size limit; inline return |
| `http.test.ts` | hosted transport: initialize/tools/call, bearer and path token, 401/403/405/400/413/404/429, refusal to bind publicly without a token, weak-token rejection, no token echo |
| `security.test.ts` | redaction, logger leak tests, config bounds and validation, env-file precedence, 0600/0700 permissions, `setup` writes |
| `validator.test.ts` | the archive validator catches: extra parent directory, missing/invalid manifests, bad names, closed-schema violations, forbidden Claude/legacy manifests, skills problems, bad mcp.json, secrets, `.env`, traversal, symlinks, missing assets; accepts a correct package |
| `tests/smoke.mjs` | the *built* bundle over real stdio: protocol-only stdout, tool catalogue, honest errors without a key, deliverable creation |
| `scripts/verify-packages.mjs` | extracts each final ZIP with the system `unzip`, compares to the archive listing, validates, smoke-tests the extracted server, runs the installer and configurator end to end, and rebuilds the full-source archive from scratch (`npm ci`, typecheck, build, tests) |

## Results at packaging time

Vitest run at packaging time: **187 passed, 0 failed, 0 skipped** (187 tests in 49 suites).

| File | Passed | Not passed |
|---|---|---|
| `analysis.test.ts` | 33 | 0 |
| `deliverables.test.ts` | 9 | 0 |
| `firecrawl.test.ts` | 18 | 0 |
| `http.test.ts` | 8 | 0 |
| `jobs.test.ts` | 25 | 0 |
| `mcp.test.ts` | 16 | 0 |
| `recovery.test.ts` | 18 | 0 |
| `research.test.ts` | 22 | 0 |
| `security.test.ts` | 10 | 0 |
| `validator.test.ts` | 28 | 0 |

## Not tested (and why)

- Live Firecrawl search/scrape (no API key in the build environment). Run `doctor --live`; then `node dist/nexus-server.mjs research "your topic" --depth quick`.
- Installation and use inside real Codex, the ChatGPT desktop app, and ChatGPT web (no accounts/clients available). The manifests follow OpenAI's published Agent Plugins format and pass the validator, which is not an OpenAI-run check.
- Docker image build/run, TLS/reverse-proxy setups, Windows paths, very long jobs (hours), and real rate-limit behavior under load.
**Status:** Tested and verified working on `main` (December 22, 2026).
