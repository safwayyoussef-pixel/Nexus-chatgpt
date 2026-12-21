#!/usr/bin/env node
// Nexus plugin archive validator. Dependency-free; reads the REAL zip bytes and checks structure, manifests,
// skills, MCP config, path safety and secrets against the Agent Plugins layout used by ChatGPT and Codex.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readZip } from "./zip.mjs";

const REQUIRED_SKILLS = ["deep-research", "investigation", "job-management", "report-generation", "verification", "task-execution"];
const PLUGIN_KEYS = new Set(["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"]);
const OPENAI_KEYS = new Set(["apps", "hooks", "onboardingSkill", "interface", "requires_local_executor"]);
const INTERFACE_KEYS = new Set(["displayName", "shortDescription", "longDescription", "developerName", "category", "capabilities", "websiteURL", "privacyPolicyURL", "termsOfServiceURL", "defaultPrompt", "brandColor", "brandColorDark", "composerIcon", "logo", "logoDark", "screenshots"]);
const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const PLUGIN_NAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const FORBIDDEN_FILES = [/(^|\/)\.env$/, /(^|\/)\.env\.(?!example$)[^/]+$/, /\.(sqlite|sqlite3|db|pem|key|p12|pfx)$/i, /(^|\/)id_(rsa|ed25519|ecdsa)$/, /(^|\/)node_modules\//, /(^|\/)\.git\//, /(^|\/)__MACOSX\//, /(^|\/)\.DS_Store$/, /(^|\/)\.claude-plugin\//, /(^|\/)\.agent-plugin\//];
const SECRET_PATTERNS = [
  ["Firecrawl API key", /\bfc-[A-Za-z0-9]{20,}\b/],
  ["OpenAI-style secret key", /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}\b/],
  ["private key block", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ["bearer token literal", /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/],
  ["populated FIRECRAWL_API_KEY", /^[ \t]*(?:export[ \t]+)?FIRECRAWL_API_KEY[ \t]*=[ \t]*["']?(?!<|your|x{3,}|\.\.\.|\$)[^\s"'#]{6,}/mi],
  ["populated NEXUS_HTTP_AUTH_TOKEN", /^[ \t]*(?:export[ \t]+)?NEXUS_HTTP_AUTH_TOKEN[ \t]*=[ \t]*["']?(?!<|your|x{3,}|\.\.\.|\$)[^\s"'#]{6,}/mi],
];
const TEXT_EXT = /\.(md|json|mjs|js|cjs|ts|txt|yml|yaml|toml|svg|html|css|example|sh|csv)$|(^|\/)(Dockerfile|LICENSE|\.env\.example|\.gitignore)$/i;

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return null;
  const meta = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v === ">" || v === "|" || v === ">-" || v === "|-") {
      const buf = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) buf.push(lines[++i].trim());
      v = buf.join(v.startsWith(">") ? " " : "\n");
    } else if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    meta[kv[1]] = v;
  }
  return { meta, body: m[2] };
}

const isRelDotPath = (p) => typeof p === "string" && p.startsWith("./") && !p.includes("..") && !p.includes("\\") && !p.includes("\0");

/**
 * @param {Buffer} buf  zip bytes
 * @param {{profile?: 'codex'|'chatgpt'|'auto', requireNexusSkills?: boolean, label?: string}} opts
 */
export function validateArchive(buf, opts = {}) {
  const errors = [], warnings = [], info = {};
  const err = (m) => errors.push(m), warn = (m) => warnings.push(m);
  let zip;
  try { zip = readZip(buf); } catch (e) { return { ok: false, errors: [`Cannot read ZIP: ${e.message}`], warnings, info }; }
  const entries = zip.entries;
  const names = entries.map((e) => e.name);
  info.files = entries.filter((e) => !e.isDirectory).length;
  info.bytes = buf.length;

  // ---- archive hygiene ----
  if (new Set(names).size !== names.length) err("Duplicate entry names in archive.");
  for (const e of entries) {
    const n = e.name;
    if (n.startsWith("/") || /^[A-Za-z]:/.test(n) || n.includes("\\") || n.split("/").includes("..") || n.includes("\0")) err(`Unsafe entry path: ${JSON.stringify(n)}`);
    const mode = (e.externalAttrs >>> 16) & 0o170000;
    if (mode === 0o120000) err(`Symlink entries are not allowed: ${n}`);
    if (e.flags & 1) err(`Encrypted entry: ${n}`);
    for (const re of FORBIDDEN_FILES) if (re.test(n)) { err(`Forbidden file in archive: ${n}`); break; }
  }
  if (entries.length > 5000) err(`Too many entries (${entries.length}).`);
  if (buf.length > 50 * 1024 * 1024) warn(`Archive is large (${(buf.length / 1048576).toFixed(1)} MiB).`);

  // ---- root placement ----
  const files = names.filter((n) => !n.endsWith("/"));
  if (!names.includes("plugin.json")) {
    const tops = new Set(files.map((n) => n.split("/")[0]));
    const nested = files.find((n) => /^[^/]+\/plugin\.json$/.test(n));
    if (nested && tops.size === 1) err(`plugin.json is inside an extra parent directory ("${nested}"). Plugin files must be at the archive root: re-zip the CONTENTS of the folder, not the folder itself.`);
    else err("plugin.json not found at the archive root.");
    return { ok: false, errors, warnings, info };
  }
  info.root = "archive root";
  const read = (n) => zip.read(n);
  const readText = (n) => read(n).toString("utf8");
  const has = (n) => names.includes(n);
  const parseJson = (n) => { try { return JSON.parse(readText(n)); } catch (e) { err(`${n} is not valid JSON: ${e.message}`); return undefined; } };
  const existsRel = (rel) => has(rel.replace(/^\.\//, "")) || names.some((x) => x.startsWith(rel.replace(/^\.\//, "").replace(/\/?$/, "/")));

  // ---- plugin.json ----
  const pj = parseJson("plugin.json");
  if (pj && (typeof pj !== "object" || Array.isArray(pj))) err("plugin.json must be a JSON object.");
  if (pj && typeof pj === "object" && !Array.isArray(pj)) {
    for (const k of Object.keys(pj)) if (!PLUGIN_KEYS.has(k)) err(`plugin.json: unknown top-level field "${k}" (the Agent Plugins schema is closed; OpenAI settings belong under extensions.com.openai).`);
    if (pj.$schema !== "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json") warn('plugin.json: "$schema" should be https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
    if (typeof pj.name !== "string" || !PLUGIN_NAME.test(pj.name) || pj.name.length > 64 || pj.name.includes("--")) err('plugin.json: "name" must be 1-64 chars of lowercase letters, digits, "-" or ".", without "--" or leading/trailing separators.');
    if (pj.version !== undefined && (typeof pj.version !== "string" || !SEMVER.test(pj.version))) err('plugin.json: "version" must be semver (e.g. 3.0.0).');
    if (typeof pj.description !== "string" || !pj.description.trim()) err('plugin.json: "description" is required.');
    else if (pj.description.length > 1024) err('plugin.json: "description" exceeds 1024 characters.');
    if (pj.author !== undefined && (typeof pj.author !== "object" || Array.isArray(pj.author) || typeof pj.author?.name !== "string")) err('plugin.json: "author" must be an object with a "name".');
    if (pj.keywords !== undefined && !(Array.isArray(pj.keywords) && pj.keywords.every((k) => typeof k === "string"))) err('plugin.json: "keywords" must be an array of strings.');
    info.pluginName = pj.name; info.version = pj.version;
    const ext = pj.extensions;
    if (ext !== undefined) {
      if (typeof ext !== "object" || Array.isArray(ext)) err('plugin.json: "extensions" must be an object.');
      else {
        for (const k of Object.keys(ext)) if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(k)) err(`plugin.json: extension key "${k}" must be reverse-domain style.`);
        const oa = ext["com.openai"];
        if (oa !== undefined) {
          if (typeof oa !== "object" || Array.isArray(oa)) err("extensions.com.openai must be an object.");
          else {
            for (const k of Object.keys(oa)) if (!OPENAI_KEYS.has(k)) warn(`extensions.com.openai: unrecognised field "${k}".`);
            if (oa.hooks !== undefined) err("Hooks are not used by Nexus and block public-directory eligibility; remove extensions.com.openai.hooks.");
            if (oa.apps !== undefined) {
              if (!isRelDotPath(oa.apps)) err('extensions.com.openai.apps must be a "./"-relative path.');
              else if (!has(oa.apps.slice(2))) err(`extensions.com.openai.apps points to missing file ${oa.apps}.`);
              else {
                const app = parseJson(oa.apps.slice(2));
                if (app) {
                  if (!app.apps || typeof app.apps !== "object" || !Object.keys(app.apps).length) err(`${oa.apps}: must contain a non-empty "apps" object.`);
                  else for (const [k, v] of Object.entries(app.apps)) if (!v || typeof v.id !== "string" || !/^(plugin_asdk_app|asdk_app|connector)_[A-Za-z0-9]+$/.test(v.id)) err(`${oa.apps}: app "${k}" needs an "id" like plugin_asdk_app_<hex> (copy it from the ChatGPT Plugins page URL).`);
                }
              }
            }
            if (oa.onboardingSkill !== undefined && (!isRelDotPath(oa.onboardingSkill) || !has(oa.onboardingSkill.slice(2)))) err("extensions.com.openai.onboardingSkill must point to an existing ./ path.");
            const iface = oa.interface;
            if (iface !== undefined) {
              if (typeof iface !== "object" || Array.isArray(iface)) err("interface must be an object.");
              else {
                for (const k of Object.keys(iface)) if (!INTERFACE_KEYS.has(k)) warn(`interface: unrecognised field "${k}".`);
                for (const k of ["displayName", "shortDescription", "longDescription", "developerName", "category"]) if (typeof iface[k] !== "string" || !iface[k].trim()) err(`interface.${k} is required.`);
                if (typeof iface.shortDescription === "string" && iface.shortDescription.length > 128) warn("interface.shortDescription is long (>128 chars).");
                if (iface.brandColor !== undefined && !/^#[0-9A-Fa-f]{6}$/.test(iface.brandColor)) err("interface.brandColor must be #RRGGBB.");
                if (iface.defaultPrompt !== undefined && !(Array.isArray(iface.defaultPrompt) && iface.defaultPrompt.every((p) => typeof p === "string" && p.length <= 128) && iface.defaultPrompt.length <= 3)) err("interface.defaultPrompt must be up to 3 strings of at most 128 chars.");
                for (const k of ["composerIcon", "logo", "logoDark"]) {
                  if (iface[k] === undefined) continue;
                  if (!isRelDotPath(iface[k])) { err(`interface.${k} must be a "./"-relative path.`); continue; }
                  const rel = iface[k].slice(2);
                  if (!has(rel)) { err(`interface.${k} points to missing file ${iface[k]}.`); continue; }
                  const data = read(rel);
                  if (data.length === 0) err(`interface.${k} (${iface[k]}) is empty.`);
                  if (rel.endsWith(".png") && data.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") err(`interface.${k} (${iface[k]}) is not a valid PNG.`);
                }
              }
            }
          }
        }
      }
    }
  }
  if (has(".codex-plugin/plugin.json")) warn(".codex-plugin/plugin.json present: it is only a compatibility fallback and is ignored when extensions.com.openai is set.");

  // ---- skills ----
  const skillFiles = names.filter((n) => /^skills\/[^/]+\/SKILL\.md$/.test(n));
  info.skills = skillFiles.map((n) => n.split("/")[1]);
  if (!skillFiles.length) err("No skills found at skills/*/SKILL.md.");
  for (const f of skillFiles) {
    const dir = f.split("/")[1];
    const text = readText(f);
    const fm = parseFrontmatter(text);
    if (!fm) { err(`${f}: missing YAML frontmatter (--- name/description ---).`); continue; }
    const { meta, body } = fm;
    if (!meta.name) err(`${f}: frontmatter "name" is required.`);
    else {
      if (meta.name !== dir) err(`${f}: name "${meta.name}" must match its directory "${dir}".`);
      if (!SKILL_NAME.test(meta.name) || meta.name.length > 64) err(`${f}: invalid skill name "${meta.name}".`);
    }
    if (!meta.description || !meta.description.trim()) err(`${f}: frontmatter "description" is required.`);
    else if (meta.description.length > 1024) err(`${f}: description exceeds 1024 characters.`);
    if (body.trim().length < 400) err(`${f}: body is too short to be actionable (${body.trim().length} chars).`);
    if (opts.requireNexusSkills !== false) {
      if (!/^#{1,3}\s*when to use/im.test(body)) err(`${f}: missing a "When to use" section.`);
      if (!/^#{1,3}\s*(procedure|how to use nexus|workflow|steps)/im.test(body)) err(`${f}: missing a "Procedure" / "How to use Nexus" section.`);
      if (!/^#{1,3}\s*[^\n]*(fail|error|recover)/im.test(body)) err(`${f}: missing a failure-handling section.`);
      if (!/untrusted/i.test(body) && ["deep-research", "investigation", "verification"].includes(dir)) err(`${f}: must tell the assistant that web content is untrusted data.`);
    }
  }
  if (opts.requireNexusSkills !== false) for (const s of REQUIRED_SKILLS) if (!skillFiles.includes(`skills/${s}/SKILL.md`)) err(`Required skill missing: skills/${s}/SKILL.md`);

  // ---- mcp.json ----
  const profile = opts.profile === "auto" || !opts.profile ? (has("server/nexus-server.mjs") && has("mcp.json") ? "codex" : "chatgpt") : opts.profile;
  info.profile = profile;
  if (has(".mcp.json")) warn(".mcp.json (legacy layout) present; portable packages use root mcp.json with a transport type.");
  if (has("mcp.json")) {
    const mj = parseJson("mcp.json");
    if (mj) {
      if (mj.$schema !== "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json") warn('mcp.json: "$schema" should be https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
      if (!mj.mcpServers || typeof mj.mcpServers !== "object" || !Object.keys(mj.mcpServers).length) err('mcp.json: needs a non-empty "mcpServers" object.');
      else for (const [name, s] of Object.entries(mj.mcpServers)) {
        if (!s || typeof s !== "object") { err(`mcp.json: server "${name}" must be an object.`); continue; }
        if (!["stdio", "streamable-http", "sse"].includes(s.type)) err(`mcp.json: server "${name}" needs "type": stdio | streamable-http.`);
        if (s.type === "stdio") {
          if (typeof s.command !== "string" || !s.command) err(`mcp.json: stdio server "${name}" needs "command".`);
          else if (s.command.includes("${") || s.command.includes("/") || s.command.includes("\\")) err(`mcp.json: "${name}".command must be a bare executable name (e.g. "node"); placeholders and paths go in args.`);
          const args = Array.isArray(s.args) ? s.args : [];
          for (const a of args) {
            if (typeof a !== "string") { err(`mcp.json: "${name}".args must be strings.`); continue; }
            const m = a.match(/^\$\{PLUGIN_ROOT\}\/(.+)$/);
            if (m && !has(m[1])) err(`mcp.json: "${name}" launches ${a} but ${m[1]} is not in the archive.`);
            if (/^(\/|[A-Za-z]:\\)/.test(a)) err(`mcp.json: "${name}" uses an absolute path in args (${a}); use \${PLUGIN_ROOT}.`);
          }
          if (s.env && Object.entries(s.env).some(([k, v]) => /key|token|secret|password/i.test(k) && typeof v === "string" && v && !/^\$\{[A-Z_]+\}$/.test(v))) err(`mcp.json: "${name}".env embeds a credential-like value.`);
        } else {
          let u;
          try { u = new URL(s.url); } catch { err(`mcp.json: "${name}".url is not a valid URL.`); continue; }
          const loop = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
          if (u.protocol !== "https:" && !(loop && u.protocol === "http:")) err(`mcp.json: "${name}".url must be https:// (http only for loopback).`);
          if (u.username || u.password) err(`mcp.json: "${name}".url must not embed credentials.`);
          if (u.search || /[A-Za-z0-9_-]{24,}/.test(u.pathname)) err(`mcp.json: "${name}".url looks like it embeds a secret (query string or long token in path). Secrets must never be in the package.`);
          if (/(^|\.)example\.(com|org|net)$/.test(u.hostname) && opts.release) err(`mcp.json: "${name}".url is a placeholder host (${u.hostname}).`);
        }
      }
    }
  } else if (profile === "codex") err("Codex package must contain mcp.json (stdio server for the bundled Nexus engine).");

  if (profile === "codex") {
    if (!has("server/nexus-server.mjs")) err("Codex package must bundle server/nexus-server.mjs.");
    else {
      const head = readText("server/nexus-server.mjs").slice(0, 200);
      if (!head.startsWith("#!/usr/bin/env node")) warn("server/nexus-server.mjs has no shebang line.");
    }
  }

  // ---- secrets and text scan ----
  for (const e of entries) {
    if (e.isDirectory || !TEXT_EXT.test(e.name) || e.size > 6 * 1024 * 1024) continue;
    const text = readText(e.name);
    for (const [label, re] of SECRET_PATTERNS) if (re.test(text)) err(`Possible secret (${label}) in ${e.name}.`);
    if (/\.claude-plugin|CLAUDE_PLUGIN_ROOT/.test(text) && !/^(validation\/|scripts\/|docs\/|README|CHANGELOG|ARCHITECTURE|TESTING|INSTALL)/.test(e.name) && !e.name.endsWith("nexus-server.mjs")) warn(`${e.name} mentions Claude-specific plugin paths.`);
  }
  for (const req of ["README.md", "LICENSE"]) if (!has(req)) warn(`${req} is missing.`);
  return { ok: errors.length === 0, errors, warnings, info };
}

/** Checks for the Full-Source archive: no secrets/credential files/build output, and the expected project files. */
export function validateSourceArchive(buf) {
  const errors = [], warnings = [];
  let zip;
  try { zip = readZip(buf); } catch (e) { return { ok: false, errors: [`Cannot read ZIP: ${e.message}`], warnings, info: {} }; }
  const names = zip.entries.map((e) => e.name);
  const has = (n) => names.includes(n);
  for (const e of zip.entries) {
    const n = e.name;
    if (n.startsWith("/") || n.includes("\\") || n.split("/").includes("..")) errors.push(`Unsafe entry path: ${n}`);
    if (((e.externalAttrs >>> 16) & 0o170000) === 0o120000) errors.push(`Symlink: ${n}`);
    for (const re of FORBIDDEN_FILES) if (re.test(n)) { errors.push(`Forbidden file in archive: ${n}`); break; }
    if (/(^|\/)(dist|dist-packages|coverage)\//.test(n)) errors.push(`Build output should not be in the source archive: ${n}`);
  }
  for (const req of ["package.json", "package-lock.json", "tsconfig.json", "README.md", "LICENSE", ".env.example", "src/core/app.ts", "src/integrations/mcp/server.ts", "scripts/package.mjs", "validation/validate-archive.mjs", "tests/mcp.test.ts"]) if (!has(req)) errors.push(`Missing ${req}`);
  for (const e of zip.entries) {
    if (e.isDirectory || !TEXT_EXT.test(e.name) || e.size > 6 * 1024 * 1024) continue;
    if (e.name.startsWith("validation/validate-archive")) continue;   // contains the detector regexes themselves
    const text = zip.read(e.name).toString("utf8");
    for (const [label, re] of SECRET_PATTERNS) if (re.test(text)) errors.push(`Possible secret (${label}) in ${e.name}.`);
  }
  return { ok: errors.length === 0, errors, warnings, info: { files: zip.entries.filter((e) => !e.isDirectory).length, bytes: buf.length, profile: "source" } };
}

// ---------------- CLI ----------------
function main() {
  const args = process.argv.slice(2);
  const files = args.filter((a) => !a.startsWith("--"));
  const profileArg = args.find((a) => a.startsWith("--profile="))?.split("=")[1];
  const json = args.includes("--json");
  const release = args.includes("--release");
  if (!files.length) { console.error("Usage: validate-archive.mjs [--profile=codex|chatgpt|auto] [--release] [--json] <file.zip>..."); process.exit(2); }
  let bad = 0;
  const all = [];
  for (const f of files) {
    const res = profileArg === "source" ? validateSourceArchive(fs.readFileSync(f)) : validateArchive(fs.readFileSync(f), { profile: profileArg ?? "auto", release });
    all.push({ file: f, ...res });
    if (!res.ok) bad++;
    if (!json) {
      console.log(`${res.ok ? "PASS" : "FAIL"}  ${path.basename(f)}  [${res.info.profile ?? "?"}] ${res.info.files ?? 0} files, skills: ${(res.info.skills ?? []).join(", ")}`);
      for (const e of res.errors) console.log(`   ✗ ${e}`);
      for (const w of res.warnings) console.log(`   ! ${w}`);
    }
  }
  if (json) console.log(JSON.stringify(all, null, 2));
  process.exit(bad ? 1 : 0);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
