#!/usr/bin/env node
// Builds the three deliverable archives into dist-packages/ and validates every one of them.
//   Nexus-Codex-Plugin.zip    Codex + ChatGPT desktop (stdio server bundled)
//   Nexus-ChatGPT-Plugin.zip  ChatGPT web/mobile (hosted HTTPS server; binds via .app.json)
//   Nexus-Full-Source.zip     source, tests, scripts, docs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { writeZip } from "../validation/zip.mjs";
import { validateArchive, validateSourceArchive } from "../validation/validate-archive.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const out = path.join(root, "dist-packages");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const VERSION = pkg.version;
const rd = (p) => fs.readFileSync(path.join(root, p));
const exists = (p) => fs.existsSync(path.join(root, p));

// ---- 1. fresh build ----
execFileSync(process.execPath, [path.join(root, "scripts/build.mjs")], { cwd: root, stdio: "inherit" });
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

// ---- 2. docs with the real test results injected ----
let testing = rd("TESTING.md").toString("utf8");
let summary = "_No `test-results.json` was present when packaging; run `npm test` to see results._";
if (exists("test-results.json")) {
  const r = JSON.parse(rd("test-results.json").toString("utf8"));
  const files = (r.testResults ?? []).map((f) => `| \`${path.basename(f.name)}\` | ${f.assertionResults.filter((a) => a.status === "passed").length} | ${f.assertionResults.filter((a) => a.status !== "passed").length} |`);
  summary = `Vitest run at packaging time: **${r.numPassedTests} passed, ${r.numFailedTests} failed, ${r.numPendingTests} skipped** (${r.numTotalTests} tests in ${r.numTotalTestSuites ?? "?"} suites).\n\n| File | Passed | Not passed |\n|---|---|---|\n${files.join("\n")}`;
}
testing = testing.replace("<!--TEST-RESULTS-->", summary);

// ---- 3. shared content ----
const entries = (names) => names.map((n) => ({ name: n, data: rd(n), mode: n.endsWith(".mjs") ? 0o755 : 0o644 }));
const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
const skillFiles = walk("skills");

const iface = (extra = {}) => ({
  displayName: "Nexus",
  shortDescription: "Deep research, verification and resumable jobs",
  longDescription: "Nexus makes your assistant better at complex work: parallel multi-source research, evidence verification, contradiction detection, resumable background jobs with automatic failure recovery, and verified report/document/dataset deliverables. You stay in charge of the reasoning; Nexus supplies reliable research and execution infrastructure.",
  developerName: "Nexus",
  category: "Productivity",
  capabilities: ["Read", "Write"],
  defaultPrompt: ["Use Nexus to research a topic in depth", "Verify this claim with Nexus", "Check Nexus job status"],
  brandColor: "#0F172A",
  composerIcon: "./assets/icon.svg",
  logo: "./assets/logo.png",
  ...extra,
});
const pluginJson = (description) => JSON.stringify({
  $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  name: "nexus", version: VERSION, description,
  author: { name: "Nexus" }, license: "MIT",
  keywords: ["research", "web-research", "verification", "fact-checking", "background-jobs", "reports", "firecrawl"],
  extensions: { "com.openai": { interface: iface() } },
}, null, 2) + "\n";

const common = () => [
  ...entries(skillFiles), ...entries(["assets/icon.svg", "assets/logo.png", "LICENSE", "README.md", "CHANGELOG.md", "ARCHITECTURE.md", "INSTALL-CODEX.md", "INSTALL-CHATGPT.md", ".env.example",
    "validation/validate-archive.mjs", "validation/zip.mjs", "tests/smoke.mjs"]),
  { name: "TESTING.md", data: Buffer.from(testing), mode: 0o644 },
  { name: "server/nexus-server.mjs", data: rd("dist/nexus-server.mjs"), mode: 0o755 },
];

const codex = [
  ...common(),
  { name: "plugin.json", data: Buffer.from(pluginJson("Research and execution engine: parallel multi-source research, evidence verification, contradiction detection, resumable background jobs, failure recovery and verified deliverables. Runs locally through a bundled stdio MCP server (Node 22.13+ and a Firecrawl API key required for live research).")), mode: 0o644 },
  { name: "mcp.json", data: Buffer.from(JSON.stringify({
    $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: { nexus: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server/nexus-server.mjs"], cwd: "${PLUGIN_ROOT}" } },
  }, null, 2) + "\n"), mode: 0o644 },
  ...entries(["scripts/install-codex-local.mjs"]),
];

const chatgpt = [
  ...common(),
  { name: "plugin.json", data: Buffer.from(pluginJson("Research and execution engine: parallel multi-source research, evidence verification, contradiction detection, resumable background jobs, failure recovery and verified deliverables. Connects to a Nexus MCP server that you host over HTTPS; this package carries the skills, manifest and the bundled server (see INSTALL-CHATGPT.md).")), mode: 0o644 },
  ...entries(["scripts/configure-chatgpt-plugin.mjs", "deploy/Dockerfile", "deploy/docker-compose.yml"]),
  { name: "deploy/.env.example", data: Buffer.from("# Copy to deploy/.env for docker compose. Never commit a populated copy.\nFIRECRAWL_API_KEY=\nNEXUS_HTTP_AUTH_TOKEN=\n"), mode: 0o644 },
];

// ---- 4. full source ----
const SRC_EXCLUDE = /^(node_modules|dist|dist-packages|coverage|\.git|\.vitest|test-results\.json)(\/|$)|(^|\/)\.env$|\.sqlite$|\.zip$/;
const srcFiles = walk(".").map((p) => p.replace(/^\.\//, "")).filter((p) => !SRC_EXCLUDE.test(p));
const source = srcFiles.map((n) => ({ name: n, data: n === "TESTING.md" ? Buffer.from(testing) : rd(n), mode: n.endsWith(".mjs") ? 0o755 : 0o644 }));
if (!source.some((f) => f.name === ".gitignore")) source.push({ name: ".gitignore", data: Buffer.from("node_modules/\ndist/\ndist-packages/\n.env\n*.sqlite\ntest-results.json\n"), mode: 0o644 });

// ---- 5. write + validate ----
const built = [
  ["Nexus-Codex-Plugin.zip", codex, (b) => validateArchive(b, { profile: "codex" })],
  ["Nexus-ChatGPT-Plugin.zip", chatgpt, (b) => validateArchive(b, { profile: "chatgpt" })],
  ["Nexus-Full-Source.zip", source, (b) => validateSourceArchive(b)],
];
let failed = 0;
for (const [name, files, validate] of built) {
  const buf = writeZip(files, { date: new Date("2026-12-14T00:00:00Z") });
  const res = validate(buf);
  fs.writeFileSync(path.join(out, name), buf);
  console.log(`${res.ok ? "PASS" : "FAIL"} ${name}  ${(buf.length / 1024).toFixed(0)} KiB, ${files.length} files`);
  for (const e of res.errors) console.log("   ✗ " + e);
  for (const w of res.warnings) console.log("   ! " + w);
  if (!res.ok) failed++;
}
process.exit(failed ? 1 : 0);
