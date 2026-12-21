#!/usr/bin/env node
// Independent end-to-end verification of the final ZIPs in dist-packages/. Uses the system `unzip` and `grep`
// (not Nexus' own ZIP code) to extract/inspect, then exercises the extracted packages for real.
//   node scripts/verify-packages.mjs [--skip-source-rebuild]
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readZip } from "../validation/zip.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const dir = path.join(root, "dist-packages");
const skipRebuild = process.argv.includes("--skip-source-rebuild");
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { if (cond) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}${detail ? " :: " + detail : ""}`); } };
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-verify-"));
const list = (d, rel = "") => fs.readdirSync(path.join(d, rel), { withFileTypes: true }).flatMap(e => e.isDirectory() ? list(d, path.join(rel, e.name)) : [path.join(rel, e.name)]);

async function rpc(serverCmd, serverArgs, cwd, env) {
  const child = spawn(serverCmd, serverArgs, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let buf = ""; const pend = new Map(); let id = 0;
  child.stdout.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) { const m = JSON.parse(l); pend.get(m.id)?.(m); } } });
  const send = (method, params) => new Promise((res, rej) => { const my = ++id; const t = setTimeout(() => rej(new Error("timeout " + method)), 15000); pend.set(my, m => { clearTimeout(t); res(m); }); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: my, method, params }) + "\n"); });
  try {
    const init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "verify", version: "1" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const tools = await send("tools/list", {});
    return { name: init.result.serverInfo.name, tools: tools.result.tools.map(t => t.name) };
  } finally { child.kill(); }
}

const zips = ["Nexus-Codex-Plugin.zip", "Nexus-ChatGPT-Plugin.zip", "Nexus-Full-Source.zip"];
const extracted = {};
for (const z of zips) {
  console.log(`\n== ${z}`);
  const file = path.join(dir, z);
  ok("file exists and is non-empty", fs.existsSync(file) && fs.statSync(file).size > 1000);
  let t = ""; try { t = sh("unzip", ["-tq", file]); } catch (e) { t = String(e.stdout) + String(e.stderr); }
  ok("system unzip integrity test passes", /No errors detected/.test(t), t.trim());
  const sys = sh("unzip", ["-Z1", file]).split("\n").filter(Boolean).filter(n => !n.endsWith("/")).sort();
  const ours = readZip(fs.readFileSync(file)).entries.filter(e => !e.isDirectory).map(e => e.name).sort();
  ok(`system listing matches Nexus reader (${sys.length} files)`, JSON.stringify(sys) === JSON.stringify(ours));
  const out = path.join(tmp, z.replace(".zip", ""));
  fs.mkdirSync(out); sh("unzip", ["-q", file, "-d", out]);
  extracted[z] = out;
  const onDisk = list(out).sort();
  ok("extracted tree equals archive listing", JSON.stringify(onDisk) === JSON.stringify(sys));
  const top = fs.readdirSync(out);
  ok("no accidental parent directory (files are at the archive root)", z.includes("Source") ? top.includes("package.json") : top.includes("plugin.json"), top.join(","));
  ok("no Claude/legacy manifests, no node_modules/.env/db files", !onDisk.some(f => /(^|\/)(\.claude-plugin|\.agent-plugin|\.codex-plugin|node_modules)\//.test(f) || /(^|\/)\.env$|\.sqlite$/.test(f)));
  // independent secret grep
  let hits = "";
  try { hits = sh("grep", ["-rEIl", "-e", "fc-[A-Za-z0-9]{20,}", "-e", "sk-[A-Za-z0-9_-]{20,}", "-e", "AKIA[0-9A-Z]{16}", "-e", "gh[pous]_[A-Za-z0-9]{30,}", "-e", "BEGIN (RSA |EC )?PRIVATE KEY", out]); } catch { hits = ""; }
  ok("independent grep finds no secrets", hits.trim() === "", hits.trim());
}

// ---------- Codex package ----------
console.log("\n== Codex package behaviour");
{
  const d = extracted["Nexus-Codex-Plugin.zip"];
  const pj = JSON.parse(fs.readFileSync(path.join(d, "plugin.json"), "utf8")), mj = JSON.parse(fs.readFileSync(path.join(d, "mcp.json"), "utf8"));
  ok("plugin.json: schema, name, version", pj.$schema.includes("agent-plugins.org") && pj.name === "nexus" && /^\d+\.\d+\.\d+$/.test(pj.version));
  ok("mcp.json: stdio, bare `node`, ${PLUGIN_ROOT} arg that exists", mj.mcpServers.nexus.type === "stdio" && mj.mcpServers.nexus.command === "node" && fs.existsSync(path.join(d, mj.mcpServers.nexus.args[0].replace("${PLUGIN_ROOT}/", ""))));
  ok("6 skills present", fs.readdirSync(path.join(d, "skills")).length === 6);
  const smoke = (() => { try { return { code: 0, out: sh(process.execPath, ["tests/smoke.mjs"], { cwd: d }) }; } catch (e) { return { code: e.status, out: String(e.stdout) }; } })();
  ok("packaged smoke test passes from the extracted tree", smoke.code === 0 && /10 passed, 0 failed/.test(smoke.out), smoke.out.slice(-300));

  const home = path.join(tmp, "home"); fs.mkdirSync(path.join(home, ".agents", "plugins"), { recursive: true });
  fs.writeFileSync(path.join(home, ".agents", "plugins", "marketplace.json"), JSON.stringify({ name: "mine", plugins: [{ name: "other", source: { source: "local", path: "./x" } }] }));
  const dry = sh(process.execPath, ["scripts/install-codex-local.mjs", "--home", home, "--dry-run"], { cwd: d });
  ok("installer --dry-run writes nothing", /dry run/.test(dry) && !fs.existsSync(path.join(home, ".codex")));
  sh(process.execPath, ["scripts/install-codex-local.mjs", "--home", home], { cwd: d });
  const mk = JSON.parse(fs.readFileSync(path.join(home, ".agents", "plugins", "marketplace.json"), "utf8"));
  const entry = mk.plugins.find(p => p.name === "nexus");
  ok("marketplace entry added, existing entries preserved", entry?.source.path === "./.codex/plugins/nexus" && entry.policy.installation === "AVAILABLE" && mk.plugins.some(p => p.name === "other"));
  const inst = path.join(home, ".codex", "plugins", "nexus");
  ok("plugin copied to the path the marketplace points at", fs.existsSync(path.join(inst, "plugin.json")) && fs.existsSync(path.join(inst, "server", "nexus-server.mjs")));
  sh(process.execPath, ["scripts/install-codex-local.mjs", "--home", home], { cwd: d });
  ok("installer is idempotent (single entry)", JSON.parse(fs.readFileSync(path.join(home, ".agents", "plugins", "marketplace.json"), "utf8")).plugins.filter(p => p.name === "nexus").length === 1);
  // Emulate the host: resolve mcp.json against the INSTALLED copy and launch exactly that.
  const s = mj.mcpServers.nexus;
  const hostRes = await rpc(s.command, s.args.map(a => a.replace("${PLUGIN_ROOT}", inst)), s.cwd.replace("${PLUGIN_ROOT}", inst), { PATH: process.env.PATH, HOME: path.join(tmp, "hosthome"), NEXUS_DATA_DIR: path.join(tmp, "hostdata"), NEXUS_LOG_LEVEL: "error" });
  ok("host-style launch of the installed plugin via mcp.json answers MCP", hostRes.name === "nexus" && hostRes.tools.length === 16, JSON.stringify(hostRes));
  fs.writeFileSync(path.join(home, ".agents", "plugins", "marketplace.json"), "{ broken");
  let refused = false; try { sh(process.execPath, ["scripts/install-codex-local.mjs", "--home", home], { cwd: d }); } catch (e) { refused = /not valid JSON/.test(String(e.stderr)); }
  ok("installer refuses to clobber an invalid marketplace.json", refused);
  fs.writeFileSync(path.join(home, ".agents", "plugins", "marketplace.json"), JSON.stringify(mk));
  sh(process.execPath, ["scripts/install-codex-local.mjs", "--home", home, "--uninstall"], { cwd: d });
  ok("uninstall removes plugin + entry, keeps others", !fs.existsSync(inst) && !JSON.parse(fs.readFileSync(path.join(home, ".agents", "plugins", "marketplace.json"), "utf8")).plugins.some(p => p.name === "nexus"));
}

// ---------- ChatGPT package ----------
console.log("\n== ChatGPT package behaviour");
{
  const d = extracted["Nexus-ChatGPT-Plugin.zip"];
  ok("default package has no mcp.json / .app.json (no fake endpoint or id)", !fs.existsSync(path.join(d, "mcp.json")) && !fs.existsSync(path.join(d, ".app.json")));
  ok("hosting assets present (server bundle, Dockerfile, compose)", ["server/nexus-server.mjs", "deploy/Dockerfile", "deploy/docker-compose.yml"].every(f => fs.existsSync(path.join(d, f))));
  const smoke = (() => { try { return { code: 0, out: sh(process.execPath, ["tests/smoke.mjs"], { cwd: d }) }; } catch (e) { return { code: e.status, out: String(e.stdout) }; } })();
  ok("packaged smoke test passes", smoke.code === 0 && /10 passed, 0 failed/.test(smoke.out));
  const outZip = path.join(tmp, "configured.zip");
  sh(process.execPath, ["scripts/configure-chatgpt-plugin.mjs", "--app-id", "plugin_asdk_app_0123abcd4567", "--out", outZip], { cwd: d });
  const cz = readZip(fs.readFileSync(outZip));
  const app = JSON.parse(cz.read(".app.json").toString()), pj = JSON.parse(cz.read("plugin.json").toString());
  ok("configure: .app.json + plugin.json apps reference written", app.apps.nexus.id === "plugin_asdk_app_0123abcd4567" && pj.extensions["com.openai"].apps === "./.app.json");
  let v = ""; try { v = sh(process.execPath, ["validation/validate-archive.mjs", "--profile=chatgpt", outZip], { cwd: d }); } catch (e) { v = String(e.stdout); }
  ok("configured ZIP passes the CLI validator", /^PASS/m.test(v), v);
  let bad = false; try { sh(process.execPath, ["scripts/configure-chatgpt-plugin.mjs", "--app-id", "nonsense", "--out", path.join(tmp, "x.zip")], { cwd: d }); } catch (e) { bad = e.status === 2; }
  ok("configure rejects a malformed app id", bad);
  const hosted = spawn(process.execPath, ["server/nexus-server.mjs", "--http", "--port", "18787"], { cwd: d, env: { PATH: process.env.PATH, HOME: path.join(tmp, "h2"), NEXUS_DATA_DIR: path.join(tmp, "d2"), NEXUS_LOG_LEVEL: "error" }, stdio: "ignore" });
  await new Promise(r => setTimeout(r, 1200));
  try {
    const hz = await (await fetch("http://127.0.0.1:18787/healthz")).json();
    const tl = await (await fetch("http://127.0.0.1:18787/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).json();
    ok("hosted mode from the extracted bundle serves /healthz and MCP over HTTP", hz.status === "ok" && tl.result.tools.length === 16);
  } finally { hosted.kill(); }
  let refusedPublic = false; try { sh(process.execPath, ["server/nexus-server.mjs", "--http", "--host", "0.0.0.0", "--port", "18788"], { cwd: d, env: { PATH: process.env.PATH, HOME: path.join(tmp, "h3"), NEXUS_DATA_DIR: path.join(tmp, "d3") }, timeout: 8000 }); } catch (e) { refusedPublic = /without authentication/.test(String(e.stderr)); }
  ok("hosted mode refuses a public bind without a token", refusedPublic);
}

// ---------- Full source ----------
console.log("\n== Full-source rebuild from the extracted archive");
if (skipRebuild) console.log("  (skipped)");
else {
  const d = extracted["Nexus-Full-Source.zip"];
  const run = (label, args) => { try { sh("npm", args, { cwd: d, maxBuffer: 64 << 20 }); ok(label, true); return true; } catch (e) { ok(label, false, String(e.stdout).slice(-600) + String(e.stderr).slice(-300)); return false; } };
  if (run("npm ci", ["ci", "--no-audit", "--no-fund"])) {
    run("typecheck", ["run", "typecheck"]);
    run("production build", ["run", "build"]);
    let t = ""; try { t = sh("npx", ["vitest", "run", "--reporter=dot"], { cwd: d, maxBuffer: 64 << 20 }); } catch (e) { t = String(e.stdout) + String(e.stderr); }
    ok("full test suite passes from the extracted source", /Tests\s+\S*\s*(\d+) passed/.test(t.replace(/\x1b\[[0-9;]*m/g, "")) && !/failed/.test(t.replace(/\x1b\[[0-9;]*m/g, "")), t.replace(/\x1b\[[0-9;]*m/g, "").slice(-300));
    const rebuilt = fs.readFileSync(path.join(d, "dist", "nexus-server.mjs"));
    const shipped = readZip(fs.readFileSync(path.join(dir, "Nexus-Codex-Plugin.zip"))).read("server/nexus-server.mjs");
    ok("bundle rebuilt from source is byte-identical to the shipped server", rebuilt.equals(shipped));
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} checks passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
