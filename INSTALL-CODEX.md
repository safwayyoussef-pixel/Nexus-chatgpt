# Installing Nexus in Codex (and the ChatGPT desktop app)

**Package:** `Nexus-Codex-Plugin.zip` — portable Agent Plugins layout (root `plugin.json`, root `mcp.json`, `skills/`), with the Nexus server pre-bundled as one file (`server/nexus-server.mjs`, no `npm install`).

## What the format requires (verified against OpenAI's docs, Dec 2026)

- `plugin.json` at the archive root, using the Agent Plugins schema; OpenAI-specific display settings live under `extensions.com.openai`.
- `mcp.json` at the root with a transport `type`. Nexus uses `{"type":"stdio","command":"node","args":["${PLUGIN_ROOT}/server/nexus-server.mjs"],"cwd":"${PLUGIN_ROOT}"}`. `command` is a bare executable (`node`); `${PLUGIN_ROOT}` is expanded by the host.
- `skills/<name>/SKILL.md` for each skill (name must equal the directory name).
- The legacy `.codex-plugin/plugin.json` layout is **not** included (it is only a compatibility fallback and is ignored when `extensions.com.openai` is present). Codex builds that predate Agent Plugins support need to be updated. `.claude-plugin/` and `.agent-plugin/` are deliberately absent (the latter is not part of any published spec).

## Requirements

- Node.js **22.13 or newer** available as `node` on the PATH of the app that launches Codex (check `node --version`). On macOS, GUI apps may not inherit your shell PATH; if the server fails to start, install Node system-wide or launch the app from a terminal.
- A Firecrawl API key.

## Install (personal / local)

```bash
unzip Nexus-Codex-Plugin.zip -d nexus-plugin
cd nexus-plugin
node tests/smoke.mjs                      # optional: proves the bundled server starts and answers MCP (no key needed)
node scripts/install-codex-local.mjs      # --dry-run to preview, --uninstall to remove
```

The installer copies the plugin to `~/.codex/plugins/nexus` and adds this entry to `~/.agents/plugins/marketplace.json` (creating the file if needed, preserving all other entries):

```json
{ "name": "nexus", "source": { "source": "local", "path": "./.codex/plugins/nexus" },
  "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" }, "category": "Productivity" }
```

Then:

```bash
node ~/.codex/plugins/nexus/server/nexus-server.mjs setup         # hidden prompt; writes ~/.nexus/.env with mode 600
node ~/.codex/plugins/nexus/server/nexus-server.mjs doctor --live  # one real search (~2 credits) to prove the key works
```

Restart Codex (or the ChatGPT desktop app), open the plugin directory, choose the local marketplace, and install **Nexus**. In ChatGPT, desktop-only plugins can be used in threads that run locally.

Manual alternative: place the unzipped folder anywhere and add the marketplace entry yourself (path relative to the marketplace root), or run `codex plugin marketplace add <dir>` if your CLI supports it — consult the current Codex docs for your version.

## Configure Firecrawl

Order of precedence (first wins): real environment variables → `$NEXUS_ENV_FILE` → `<NEXUS_DATA_DIR>/nexus.env` → `~/.nexus/.env` → `./.env`. All limits are in `.env.example`; the important ones:

| Variable | Default | Meaning |
|---|---|---|
| `FIRECRAWL_API_KEY` | — | Required for live research |
| `NEXUS_MAX_QUERIES` / `NEXUS_MAX_PAGES` | 16 / 10 | Hard per-job caps on searches and page reads |
| `NEXUS_MAX_CREDITS_PER_JOB` | 60 | Estimated-credit ceiling per job (hard stop) |
| `NEXUS_MAX_CONCURRENT_INVESTIGATIONS` | 4 | Tracks in parallel |
| `NEXUS_MAX_RETRIES`, `NEXUS_REQUEST_TIMEOUT_MS` | 3, 45000 | In-call retry and timeout |
| `NEXUS_JOB_MAX_ATTEMPTS` | 3 | Job-level attempts (resumable) |

Data lives in `~/.nexus/data` (SQLite DB + generated files). The same data is shared by Codex and the ChatGPT desktop app, so a job started in one is visible in the other.

## First use

> "Use Nexus to research *\<topic\>*. Run it as a standard investigation and tell me when it finishes."

Check `nexus_health` any time: it tells you whether the key is present, whether the provider circuit is open, and the exact limits in force.

## Background jobs in this install

Jobs run **inside the local Nexus process**. Codex starts it when needed and stops it when the session/app ends. If you close the app mid-job, Nexus hands the job back; the next launch resumes it from its checkpoints (finished tracks and already-fetched pages are reused). A ZIP-installed plugin cannot run while the app is closed.

## Publishing to the public directory (optional, not required)

Local-MCP plugins can be installed personally by anyone, but **submitting one to the public plugin directory requires OpenAI to allowlist your organization** for local MCP submissions (OpenAI docs: "Submit desktop-only plugins"). Public submission also needs website/privacy/terms URLs and developer identity verification, which this package intentionally does not invent. Add `websiteURL`, `privacyPolicyURL`, `termsOfServiceURL` to `extensions.com.openai.interface` in `plugin.json` before submitting.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Plugin installs but tools don't appear | Run `node server/nexus-server.mjs --version`; confirm Node ≥ 22.13 is the `node` the app sees. Run `node tests/smoke.mjs`. |
| `nexus_health` says `degraded` / "FIRECRAWL_API_KEY is not set" | Run `setup`, then restart the app. |
| `auth` errors / HTTP 401 | Key is wrong or revoked: re-run `setup`. |
| `budget` error / HTTP 402 | Firecrawl credits exhausted. |
| Jobs stuck in `running` after the app was killed | Normal: the lease expires (~1 min) and the next Nexus start resumes the job. |
| Garbled or no output, process exits | Something printed to stdout. Nexus logs to **stderr** only; check the app's MCP log. |
| "Refusing to modify marketplace.json" | The file isn't valid JSON; fix or move it. |
| Reset everything | Delete `~/.nexus/data` (keeps your key in `~/.nexus/.env`). |
