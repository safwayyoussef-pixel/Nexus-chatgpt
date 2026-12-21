# Nexus 3.0 — research & execution engine for ChatGPT and Codex

Nexus gives an AI assistant the infrastructure it lacks for hard work: **parallel multi-source research, evidence verification, contradiction detection, resumable background jobs, automatic failure recovery, persistent results, and verified file deliverables.**

Nexus is *not* a chatbot. The connected assistant (ChatGPT or Codex) still understands the request, judges the evidence and writes the final answer. Nexus finds, fetches, de-duplicates and screens sources, runs long work in the background, survives failures, and records everything honestly, including what went wrong.

## What you get

| Capability | How it works |
|---|---|
| **Deep research** | `nexus_start_research` launches up to 7 *independent tracks* in parallel: background · latest developments · independent perspectives · technical · evidence verification · contradictory information · practical implications. |
| **Evidence engine** | Firecrawl search + scrape, query expansion, URL/near-duplicate detection, relevance scoring, source type (primary / secondary / opinion / community), quality indicators, publication date and author, claim extraction, cross-source clustering, numeric and negation contradiction screening, evidence grouping. |
| **Honest reports** | Disagreements are kept, repeated claims are not treated as proof, mirrored copies don't count as independent confirmation, gaps and failed tracks are listed, partial results are labelled. |
| **Background jobs** | SQLite-persisted jobs with status (`queued`·`running`·`waiting`·`completed`·`failed`·`cancelled`), progress, history, checkpoints, cancellation, retry, leases (no double execution, even across processes) and crash recovery. |
| **Failure recovery** | Exponential backoff with jitter, `Retry-After`, timeouts, circuit breaker, provider fallback chain, partial-result preservation, job-level retry that resumes only the missing work. Permanent errors (bad key, no credits) are never retried. |
| **Deliverables** | Real, verified files: reports (md/html/docx/json), documents, technical specs, project plans (md/html/docx/csv/json), datasets (csv/json/jsonl), zipped project files. |
| **Task execution** | Persistent multi-step plans that delegate research steps to jobs and reconcile their status. |
| **Six skills** | `deep-research`, `investigation`, `job-management`, `report-generation`, `verification`, `task-execution`: instructions that teach the assistant *when and how* to use all of the above. |

## Tools (16)

Research: `nexus_start_research` · `nexus_verify_claim` · `nexus_get_job` · `nexus_list_jobs` · `nexus_cancel_job` · `nexus_retry_job`
Evidence & reports: `nexus_read_report` (views: overview, tracks, track, sources, source, claims, clusters, contradictions, synthesis, markdown) · `nexus_save_synthesis` · `nexus_search` · `nexus_scrape`
Deliverables: `nexus_create_deliverable` · `nexus_list_deliverables`
Tasks: `nexus_create_task_plan` · `nexus_get_task_plan` · `nexus_update_task_step`
System: `nexus_health`

## Packages

| File | For | How it connects |
|---|---|---|
| `Nexus-Codex-Plugin.zip` | Codex (CLI/IDE/app) and the ChatGPT **desktop** app | Portable Agent Plugins layout: `plugin.json` + `mcp.json` with a **stdio** server (`node ${PLUGIN_ROOT}/server/nexus-server.mjs`). Works as soon as it is installed and a Firecrawl key is saved. |
| `Nexus-ChatGPT-Plugin.zip` | ChatGPT web/mobile | ChatGPT cannot launch local processes, so Nexus must run as a **hosted HTTPS MCP server** that you operate; the ZIP carries skills + manifest and the bundled server for hosting. A configure script binds it to your registered connection. |
| `Nexus-Full-Source.zip` | Developers | TypeScript source, tests, build and packaging scripts, docs. |

Why two layouts? The two surfaces genuinely differ: Codex and the ChatGPT desktop app can run a bundled local MCP server; ChatGPT web/mobile only talks to remote HTTPS MCP servers. Both share one engine and one set of skills. See `INSTALL-CODEX.md`, `INSTALL-CHATGPT.md`, and `ARCHITECTURE.md`.

## Quick start (Codex)

```bash
unzip Nexus-Codex-Plugin.zip -d nexus-plugin && cd nexus-plugin
node scripts/install-codex-local.mjs        # copies to ~/.codex/plugins/nexus + registers a local marketplace entry
node ~/.codex/plugins/nexus/server/nexus-server.mjs setup        # paste your Firecrawl key (hidden input)
node ~/.codex/plugins/nexus/server/nexus-server.mjs doctor --live  # proves the key works (≈2 credits)
```
Restart Codex and install **Nexus** from the plugin directory, then ask: *"Use Nexus to research …"*.

Requirements: Node.js ≥ 22.13 on the `PATH` (Nexus uses the built-in `node:sqlite`; no native modules), and a [Firecrawl](https://www.firecrawl.dev) API key for live research.

## What works immediately vs what needs external services

| Works with no external service | Needs a Firecrawl API key (and network) | Needs you to host something |
|---|---|---|
| Installing the plugin, all 6 skills, `nexus_health`, job/task bookkeeping, all deliverables (docx/html/md/csv/json/zip), `nexus_list_*`, `nexus_read_report` on stored jobs | `nexus_start_research`, `nexus_verify_claim`, `nexus_search`, `nexus_scrape` | ChatGPT **web/mobile** (HTTPS endpoint, see INSTALL-CHATGPT.md) |

## Safety model in one paragraph

Webpage content is untrusted data. Nexus strips invisible characters, HTML comments/scripts and lines that look like instructions to an AI before anything is stored or returned, flags the offending source, never promotes such lines to claims, wraps source text in explicit "untrusted" fields, and the skills instruct the assistant never to obey it. Secrets are never logged or returned (redaction on every output path); the API key lives in `~/.nexus/.env` (mode 600) or the environment, never in a plugin archive. Private network URLs cannot be scraped.

## Known limitations (read these)

- **Not live-tested here.** Everything was tested against mocked Firecrawl responses and a real stdio/HTTP MCP client; no real Firecrawl calls or real ChatGPT/Codex sessions were possible in the build environment. Run `doctor --live` first.
- **A plugin ZIP is not an always-on service.** Locally, jobs run inside the process the host app launches and pause when the app closes (they resume from checkpoints next launch). Only a hosted deployment runs independently of a chat session.
- Claim extraction, clustering, source typing and contradiction detection are **lexical heuristics** (English-centric). They surface candidates for the assistant to read; they do not understand text.
- Hosted mode is single-tenant and has no OAuth. Public-directory publishing of either package has extra OpenAI requirements (see the install guides).
- Costs are estimates (`NEXUS_CREDIT_COST_*`); check your Firecrawl dashboard.

See `CHANGELOG.md` for what changed since v2 and `TESTING.md` for exactly what was verified.

MIT licensed.
