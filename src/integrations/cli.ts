import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { Writable } from "node:stream";

// Fail early and clearly on unsupported Node versions (node:sqlite is unflagged from 22.13).
{
  const [maj = 0, min = 0] = process.versions.node.split(".").map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) {
    process.stderr.write(`Nexus requires Node.js 22.13 or newer (found ${process.versions.node}). Install a current Node LTS and make sure it is the "node" your application launches.\n`);
    process.exit(1);
  }
}

// Silence only node:sqlite's ExperimentalWarning; other warnings pass through (stderr).
const origEmit = process.emitWarning.bind(process);
(process as { emitWarning: unknown }).emitWarning = (w: unknown, ...rest: unknown[]) => {
  if (String(typeof w === "string" ? w : (w as Error)?.message).includes("SQLite")) return;
  return (origEmit as (...a: unknown[]) => void)(w, ...rest);
};

const HELP = `Nexus 3.0.0 — research & execution engine (MCP server for ChatGPT and Codex)

Usage: node nexus-server.mjs [command] [options]

  (no command)        Run as a local stdio MCP server (what Codex / ChatGPT desktop launch)
  --http              Run as a hosted streamable-HTTP MCP server (for ChatGPT web/mobile)
        --host H --port N   (defaults 127.0.0.1:8787; non-loopback requires NEXUS_HTTP_AUTH_TOKEN)
  setup               Securely save your Firecrawl API key to ~/.nexus/.env (chmod 600)
  doctor [--live]     Print configuration health; --live makes one real search (~2 credits)
  research "topic" [--depth quick|standard|deep]   Run an investigation in the terminal and print the report
  report <job_id>     Print a stored report as Markdown
  --version | --help
`;

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function promptSecret(question: string): Promise<string> {
  const muted = new Writable({ write(_c, _e, cb) { cb(); } });
  process.stderr.write(question);
  const rl = readline.createInterface({ input: process.stdin, output: muted, terminal: true });
  return new Promise(resolve => rl.question("", ans => { rl.close(); process.stderr.write("\n"); resolve(ans.trim()); }));
}

export function upsertEnvVar(file: string, key: string, value: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l, i, a) => !(l === "" && i === a.length - 1)) : [];
  const idx = lines.findIndex(l => new RegExp(`^\\s*(export\\s+)?${key}\\s*=`).test(l));
  const line = `${key}=${value}`;
  if (idx >= 0) lines[idx] = line; else lines.push(line);
  fs.writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] && !args[0].startsWith("-") ? args[0] : undefined;
  if (args.includes("--help") || args.includes("-h") || cmd === "help") { process.stdout.write(HELP); return; }
  if (args.includes("--version")) { process.stdout.write("3.0.0\n"); return; }

  if (cmd === "setup") {
    const { describeKey } = await import("../core/secrets.js");
    const key = process.env.FIRECRAWL_API_KEY?.trim() || await promptSecret("Paste your Firecrawl API key (input hidden): ");
    const d = describeKey(key);
    if (!d.present || !d.looksValid) { process.stderr.write(`Rejected: ${d.hint}\n`); process.exit(1); }
    const file = path.join(os.homedir(), ".nexus", ".env");
    upsertEnvVar(file, "FIRECRAWL_API_KEY", key);
    process.stderr.write(`Saved to ${file} (permissions 600). Run "node nexus-server.mjs doctor --live" to verify it works.\n`);
    return;
  }

  const { createApp } = await import("../core/app.js");
  const { loadConfig, loadEnv } = await import("../core/config.js");

  if (cmd === "doctor") {
    const config = loadConfig(loadEnv());
    const app = createApp({ config, mode: "test", startManager: false });
    const { createNexusServer } = await import("./mcp/server.js");
    void createNexusServer;
    const { describeKey } = await import("../core/secrets.js");
    const out: Record<string, unknown> = { node: process.version, api_key: describeKey(config.firecrawlApiKey), db_path: config.dbPath, output_dir: config.outputDir, jobs: app.store.counts() };
    if (args.includes("--live")) {
      try { const r = await app.chain.search("nexus connectivity check", { limit: 1 }); out.live_check = { ok: true, results: r.hits.length }; }
      catch (e) { out.live_check = { ok: false, error: e instanceof Error ? e.message : String(e) }; process.exitCode = 1; }
    }
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    await app.close();
    return;
  }

  if (cmd === "research" || cmd === "report") {
    const config = loadConfig(loadEnv());
    const app = createApp({ config, mode: "test" });
    try {
      const { renderReportMarkdown } = await import("../reports/render.js");
      let jobId = args[1] ?? "";
      if (cmd === "research") {
        const topic = args[1];
        if (!topic) { process.stderr.write("Usage: research \"topic\" [--depth quick|standard|deep]\n"); process.exit(2); }
        const depth = (arg(args, "--depth") ?? "quick") as "quick" | "standard" | "deep";
        const r = app.manager.submit({ topic, mode: "research", depth });
        jobId = r.job.id;
        process.stderr.write(`job ${jobId} (${r.duplicate})\n`);
        let last = "";
        for (;;) {
          const j = await app.manager.waitFor(jobId, 1500);
          const line = `${j?.status} ${j?.progress}% ${j?.phase ?? ""}`;
          if (line !== last) { process.stderr.write(line + "\n"); last = line; }
          if (!j || ["completed", "failed", "cancelled"].includes(j.status)) { if (j?.error) process.stderr.write(`error: ${j.error}\n`); break; }
        }
      }
      const stored = app.store.getReport(jobId);
      if (!stored) { process.stderr.write("No report for that job.\n"); process.exitCode = 1; }
      else process.stdout.write(renderReportMarkdown(stored.report as never, stored.synthesis) + "\n");
    } finally { await app.close(); }
    return;
  }

  const config = loadConfig(loadEnv());
  if (args.includes("--http")) {
    const { runHttp } = await import("./http.js");
    const app = createApp({ config, mode: "http" });
    const host = arg(args, "--host"), port = arg(args, "--port");
    try {
      const h = await runHttp(app, { ...(host ? { host } : {}), ...(port ? { port: Number(port) } : {}) });
      const stop = async () => { await h.close(); await app.close(); process.exit(0); };
      process.on("SIGINT", () => void stop()); process.on("SIGTERM", () => void stop());
    } catch (e) { process.stderr.write(`Failed to start: ${e instanceof Error ? e.message : String(e)}\n`); await app.close(); process.exit(1); }
    return;
  }
  const { runStdio } = await import("./stdio.js");
  await runStdio(createApp({ config, mode: "stdio" }));
}

main().catch(e => { process.stderr.write(`nexus: ${e instanceof Error ? e.message : String(e)}\n`); process.exit(1); });
