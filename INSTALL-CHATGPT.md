# Installing Nexus in ChatGPT

**Package:** `Nexus-ChatGPT-Plugin.zip`

> **Status of these instructions.** The file formats, commands and Nexus-side behavior below were verified (see TESTING.md). The ChatGPT-side clicks could **not** be exercised in the build environment (no ChatGPT account), so they are described from OpenAI's current documentation and may differ slightly in your UI or plan. Official references: *Plugins → Build → Package your plugin*, *Deploy → Connect and test your plugin*, *Deploy → Desktop-only plugins* on developers.openai.com.

## Pick your path

| You use | Do this |
|---|---|
| **ChatGPT desktop app** (local threads) | Use **`Nexus-Codex-Plugin.zip`** — see `INSTALL-CODEX.md`. Desktop-only plugins can run a bundled local server. This is the easiest route and needs no hosting. |
| **ChatGPT web / mobile** | Follow this guide: ChatGPT cannot start local processes, so Nexus must run as a **hosted HTTPS MCP server** that you operate. |

## Why hosting is required for web/mobile

ChatGPT reaches tools only through remote MCP servers over HTTPS (streamable HTTP). A ZIP cannot supply an always-on service by itself. This package therefore contains (a) the plugin definition + six skills, and (b) the same Nexus server in a single file (`server/nexus-server.mjs`) plus a Dockerfile so you can host it.

## Step 1 — Host the server

Requirements: a machine with Node ≥ 22.13 (or Docker), a Firecrawl key, and an HTTPS URL that reaches it.

```bash
unzip Nexus-ChatGPT-Plugin.zip -d nexus-plugin && cd nexus-plugin
node tests/smoke.mjs                                   # proves the bundle runs (no key needed)

export FIRECRAWL_API_KEY=...                           # set in your shell / secret manager, never in a file you share
export NEXUS_HTTP_AUTH_TOKEN="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
node server/nexus-server.mjs --http --host 0.0.0.0 --port 8787
```

Or with Docker (`deploy/Dockerfile`, `deploy/docker-compose.yml`; put the two secrets in `deploy/.env`). Docker was **not** built in the verification environment.

Put TLS in front (a reverse proxy such as Caddy/nginx, or a tunnel). The endpoint is `https://<your-host>/mcp`. Check `https://<your-host>/healthz` → `{"status":"ok",...}`.

### Authentication: read this

ChatGPT's custom MCP connection supports **OAuth or no authentication**; it does not let you attach a static API key header. Nexus does **not** implement OAuth. Nexus enforces a token on every request and accepts it as either `Authorization: Bearer <token>` or as a path segment: `https://<host>/mcp/<NEXUS_HTTP_AUTH_TOKEN>`.

So for ChatGPT you have these options, in order of preference:

1. **Private connectivity** (OpenAI's Secure MCP Tunnel, or an allow-listed network path) to a loopback-bound server. Nothing is exposed publicly.
2. **Secret-URL**: register `https://<host>/mcp/<token>` with "no authentication". The token acts as a capability: anyone with the URL can spend your Firecrawl credits. It will appear in proxy access logs; scrub them, rotate the token if it leaks (restart with a new `NEXUS_HTTP_AUTH_TOKEN`), and never paste the URL into chats or screenshots.
3. Do **not** run it without a token on a public address — Nexus refuses to start on a non-loopback address without `NEXUS_HTTP_AUTH_TOKEN`.

Built-in protections: per-IP rate limit, request body cap, Origin allow-list (`chatgpt.com`, `chat.openai.com`), per-job credit/page/query caps. It is single-tenant: everyone who can reach it shares one key, one database and one budget.

## Step 2 — Register the connection in ChatGPT

In ChatGPT's Plugins area (developer/custom connection options depend on your plan and workspace settings), add a custom MCP server using your HTTPS URL, choose the authentication mode from the options above, and create/test the plugin from that connection. After creation ChatGPT shows an app identifier of the form `plugin_asdk_app_<hex>` (visible in the plugin's page URL — follow the current "Connect and test your plugin" doc). Run a test prompt: *"Run nexus_health"*.

## Step 3 — Bind this package to that connection and upload

```bash
node scripts/configure-chatgpt-plugin.mjs --app-id plugin_asdk_app_<hex> --out Nexus-ChatGPT-Plugin.zip
```

This writes `.app.json` (`{"apps":{"nexus":{"id":"plugin_asdk_app_..."}}}`), sets `extensions.com.openai.apps` in `plugin.json`, validates the new archive with the bundled validator, and writes the ZIP. **No URL, token or key is placed in the archive** (the validator rejects any that look like it). Use the resulting ZIP wherever ChatGPT accepts a plugin package (your workspace's plugin publishing flow or the submission portal's *Upload ZIP*) so the six skills travel with the connection.

The default ZIP you downloaded is valid but **skills-only** until you run the configure step; the skills tell the assistant to check `nexus_health` and explain setup if Nexus tools are missing.

## Public directory submission (not done by this package)

OpenAI's public directory has additional requirements this package does not satisfy and does not fake: public remote MCP servers cannot rely on API keys or fixed bearer tokens (OAuth or no-auth only), and listings need website, privacy-policy and terms URLs plus identity verification. Treat this package as a private/workspace plugin unless you add those.

## How background jobs behave when hosted

Jobs run inside the hosted server process and continue independently of chat sessions while the server is up. They persist in SQLite at `NEXUS_DATA_DIR` (mount a volume!). If the server restarts, running jobs are resumed from checkpoints. Generated files stay on the **server**; ask the assistant to use `return_inline` to get content in chat.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Server exits: "Refusing to listen on … without authentication" | Set `NEXUS_HTTP_AUTH_TOKEN` (≥24 chars) or bind to 127.0.0.1 behind a proxy/tunnel. |
| 401 from `/mcp` | Missing/incorrect token (header or path). |
| 403 "Origin not allowed" | A browser-originated request from another origin; ChatGPT's own origins are allowed. Adjust `NEXUS_HTTP_ALLOWED_ORIGINS` only if you know why. |
| 429 | Per-IP limit (`NEXUS_HTTP_RATE_LIMIT_PER_MINUTE`). |
| Tools missing in ChatGPT | Wrong URL/path; test `curl -s -X POST https://<host>/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'` (add the token). |
| `nexus_health` degraded | Provider key missing/invalid; check `FIRECRAWL_API_KEY` in the server's environment. |
| configure script: "does not look like an app id" | Copy the full `plugin_asdk_app_…` id. |
