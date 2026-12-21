#!/usr/bin/env node
// Binds this plugin to YOUR hosted Nexus connection in ChatGPT and writes a ready-to-upload ZIP.
//
// Flow: host the server (see INSTALL-CHATGPT.md) -> in ChatGPT add it as a custom MCP server / create the plugin from it
// -> copy the plugin's app id (it looks like plugin_asdk_app_<hex>) -> run:
//     node scripts/configure-chatgpt-plugin.mjs --app-id plugin_asdk_app_0123abcd --out Nexus-ChatGPT-Plugin.zip
// The ZIP then contains .app.json and plugin.json -> extensions.com.openai.apps. No URL, token or key is ever written into it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeZip } from "../validation/zip.mjs";
import { validateArchive } from "../validation/validate-archive.mjs";

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const appId = opt("--app-id");
const out = path.resolve(opt("--out") ?? "Nexus-ChatGPT-Plugin.zip");
if (args.includes("--help") || !appId) { console.log("Usage: node scripts/configure-chatgpt-plugin.mjs --app-id <plugin_asdk_app_...> [--out file.zip]"); process.exit(appId ? 0 : 2); }
if (!/^(plugin_asdk_app|asdk_app|connector)_[A-Za-z0-9]+$/.test(appId)) { console.error('That does not look like an app id (expected e.g. "plugin_asdk_app_0123abcd").'); process.exit(2); }

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_TOP = new Set([".git", "node_modules"]);
const files = [];
(function walk(dir, rel = "") {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!rel && SKIP_TOP.has(e.name)) continue;
    if (e.isSymbolicLink()) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(path.join(dir, e.name), r);
    else if (r !== ".app.json" && !r.endsWith(".zip")) files.push({ name: r, data: fs.readFileSync(path.join(dir, e.name)), mode: e.name.endsWith(".mjs") ? 0o755 : 0o644 });
  }
})(root);

const pj = files.find((f) => f.name === "plugin.json");
if (!pj) { console.error("plugin.json not found; run this from the unzipped plugin."); process.exit(1); }
const manifest = JSON.parse(pj.data.toString("utf8"));
manifest.extensions = manifest.extensions ?? {};
manifest.extensions["com.openai"] = { ...(manifest.extensions["com.openai"] ?? {}), apps: "./.app.json" };
pj.data = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
files.push({ name: ".app.json", data: Buffer.from(JSON.stringify({ apps: { nexus: { id: appId } } }, null, 2) + "\n"), mode: 0o644 });

const zip = writeZip(files);
const res = validateArchive(zip, { profile: "chatgpt" });
if (!res.ok) { console.error("Generated archive failed validation:\n - " + res.errors.join("\n - ")); process.exit(1); }
fs.writeFileSync(out, zip);
console.log(`Wrote ${out} (${(zip.length / 1024).toFixed(0)} KiB), validated OK. Upload it where ChatGPT asks for a plugin ZIP.`);
for (const w of res.warnings) console.log("  note: " + w);
