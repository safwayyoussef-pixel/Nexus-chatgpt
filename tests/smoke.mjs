#!/usr/bin/env node
// Dependency-free smoke test for a built/packaged Nexus server. Spawns the server over real stdio and exercises it.
// Usage: node tests/smoke.mjs [path/to/nexus-server.mjs]    (no API key or network needed)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.resolve(process.argv[2] ?? [path.join(here, "..", "server", "nexus-server.mjs"), path.join(here, "..", "dist", "nexus-server.mjs")].find((p) => fs.existsSync(p)) ?? "");
if (!fs.existsSync(server)) { console.error("server bundle not found: " + server); process.exit(2); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-smoke-"));
const env = { PATH: process.env.PATH, HOME: tmp, USERPROFILE: tmp, NEXUS_DATA_DIR: path.join(tmp, "data"), NEXUS_LOG_LEVEL: "error", FIRECRAWL_API_KEY: "" };
const child = spawn(process.execPath, [server], { env, stdio: ["pipe", "pipe", "pipe"] });
let buf = "", errBuf = "";
const waiting = new Map();
child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let m; try { m = JSON.parse(line); } catch { fail("stdout carried a non-JSON line (stdout must be protocol-only): " + line.slice(0, 120)); } waiting.get(m.id)?.(m); } });
child.stderr.on("data", (d) => { errBuf += d; });
let id = 0, failures = 0, passes = 0;
const send = (method, params) => new Promise((res, rej) => { const my = ++id; const t = setTimeout(() => rej(new Error(`timeout waiting for ${method}`)), 15000); waiting.set(my, (m) => { clearTimeout(t); res(m); }); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: my, method, params }) + "\n"); });
const check = (name, ok, detail = "") => { if (ok) { passes++; console.log("  ok   " + name); } else { failures++; console.log("  FAIL " + name + (detail ? " :: " + detail : "")); } };
function fail(m) { console.error("FATAL: " + m); child.kill(); process.exit(1); }
const tool = async (name, args = {}) => { const r = await send("tools/call", { name, arguments: args }); const text = r.result?.content?.[0]?.text ?? ""; let json; try { json = JSON.parse(text); } catch { /* not json */ } return { isError: Boolean(r.result?.isError), text, json, raw: r }; };

try {
  console.log(`smoke test: ${server}`);
  const init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });
  check("initialize returns server info", init.result?.serverInfo?.name === "nexus");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const list = await send("tools/list", {});
  const names = (list.result?.tools ?? []).map((t) => t.name);
  const required = ["nexus_start_research", "nexus_get_job", "nexus_list_jobs", "nexus_cancel_job", "nexus_read_report", "nexus_save_synthesis", "nexus_health"];
  check(`tools/list exposes ${names.length} tools incl. all required`, required.every((n) => names.includes(n)), names.join(","));
  check("every tool has description + inputSchema + annotations", (list.result?.tools ?? []).every((t) => t.description?.length > 50 && t.inputSchema?.type === "object" && t.annotations));
  const h = await tool("nexus_health");
  check("nexus_health works without a key and reports degraded honestly", h.json?.status === "degraded" && /FIRECRAWL_API_KEY/.test(h.text));
  const s = await tool("nexus_start_research", { topic: "smoke test topic about nothing" });
  check("research without a key fails with a clear config error (no fake job)", s.isError && s.json?.error?.code === "config");
  const l = await tool("nexus_list_jobs");
  check("no job was created by the failed start", l.json?.total === 0);
  const d = await tool("nexus_create_deliverable", { kind: "document", format: "docx", title: "Smoke", sections: [{ heading: "Hello", body: "world **bold**" }] });
  check("deliverable is created and verified on disk", d.json?.verified === true && fs.existsSync(d.json.path) && fs.statSync(d.json.path).size === d.json.bytes, d.text.slice(0, 200));
  const bad = await tool("nexus_create_deliverable", { kind: "project_files", format: "zip", title: "x", files: [{ path: "../evil", content: "x" }] });
  check("path traversal in project files is rejected", bad.isError);
  const key = await tool("nexus_health", { live_check: false });
  check("output never contains credentials", !/fc-[A-Za-z0-9]{12,}/.test(key.text));
  check("stderr contains no stack traces", !/\n\s+at /.test(errBuf), errBuf.slice(0, 300));
} catch (e) { failures++; console.log("  FAIL " + e.message); }
child.stdin.end();
setTimeout(() => child.kill(), 1500).unref();
child.on("close", () => { fs.rmSync(tmp, { recursive: true, force: true }); console.log(`\n${passes} passed, ${failures} failed`); process.exit(failures ? 1 : 0); });
