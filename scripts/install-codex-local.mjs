#!/usr/bin/env node
// Installs this plugin folder as a personal Codex / ChatGPT-desktop plugin:
//   1. copies the plugin to  <home>/.codex/plugins/nexus
//   2. adds an entry to      <home>/.agents/plugins/marketplace.json  (creating it if needed; other entries are preserved)
// Then restart Codex / the ChatGPT desktop app and install "Nexus" from the plugin directory.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
if (flag("--help")) { console.log("Usage: node scripts/install-codex-local.mjs [--home <dir>] [--dry-run] [--uninstall]"); process.exit(0); }

const home = path.resolve(opt("--home") ?? os.homedir());
const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const name = "nexus";
const dest = path.join(home, ".codex", "plugins", name);
const marketplace = path.join(home, ".agents", "plugins", "marketplace.json");
const dry = flag("--dry-run");
const say = (m) => console.log((dry ? "[dry-run] " : "") + m);

const manifest = JSON.parse(fs.readFileSync(path.join(src, "plugin.json"), "utf8"));
if (manifest.name !== name) { console.error(`Unexpected plugin name "${manifest.name}".`); process.exit(1); }

function readMarketplace() {
  if (!fs.existsSync(marketplace)) return { name: "local-plugins", interface: { displayName: "Local plugins" }, plugins: [] };
  try { const j = JSON.parse(fs.readFileSync(marketplace, "utf8")); if (!Array.isArray(j.plugins)) j.plugins = []; return j; }
  catch (e) { console.error(`Refusing to modify ${marketplace}: it is not valid JSON (${e.message}). Fix or move it and re-run.`); process.exit(1); }
}

if (flag("--uninstall")) {
  const m = readMarketplace();
  m.plugins = m.plugins.filter((p) => p.name !== name);
  say(`remove ${dest}`); say(`update ${marketplace}`);
  if (!dry) { fs.rmSync(dest, { recursive: true, force: true }); if (fs.existsSync(marketplace)) fs.writeFileSync(marketplace, JSON.stringify(m, null, 2) + "\n"); }
  console.log("Uninstalled. Your data in ~/.nexus (database, API key) was left untouched.");
  process.exit(0);
}

const SKIP = new Set([".git", "node_modules"]);
function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIP.has(e.name) || e.isSymbolicLink()) continue;
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b); else fs.copyFileSync(a, b);
  }
}
if (path.resolve(src) === path.resolve(dest)) { console.error("Run this from the unzipped package, not from the install location."); process.exit(1); }
say(`copy ${src} -> ${dest}`);
if (!dry) { fs.rmSync(dest, { recursive: true, force: true }); copyDir(src, dest); fs.chmodSync(path.join(dest, "server", "nexus-server.mjs"), 0o755); }

const m = readMarketplace();
const entry = { name, source: { source: "local", path: "./.codex/plugins/nexus" }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" };
const i = m.plugins.findIndex((p) => p.name === name);
if (i >= 0) m.plugins[i] = entry; else m.plugins.push(entry);
say(`${i >= 0 ? "update" : "add"} marketplace entry in ${marketplace}`);
if (!dry) { fs.mkdirSync(path.dirname(marketplace), { recursive: true }); fs.writeFileSync(marketplace, JSON.stringify(m, null, 2) + "\n"); }

console.log(`
Nexus ${manifest.version} installed${dry ? " (dry run: nothing written)" : ""}.
Next:
  1. Save your Firecrawl key:   node ${path.join(dest, "server", "nexus-server.mjs")} setup
  2. Verify it:                 node ${path.join(dest, "server", "nexus-server.mjs")} doctor --live
  3. Restart Codex (or the ChatGPT desktop app) and install "Nexus" from the plugin directory ("Local plugins").
`);
