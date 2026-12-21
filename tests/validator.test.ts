import { describe, expect, it } from "vitest";
import { validateArchive, validateSourceArchive } from "../validation/validate-archive.mjs";
import { writeZip } from "../validation/zip.mjs";

const REQUIRED = ["deep-research", "investigation", "job-management", "report-generation", "verification", "task-execution"];
const skill = (name: string, extra = "") => `---\nname: ${name}\ndescription: Does a thing for ${name} when the user asks for it.\n---\n\n# ${name}\n\n## When to use\nUse when the user needs ${name}. ${"This paragraph explains actions in detail. ".repeat(10)}\n\n## Procedure\n1. Call the tools.\n\n## Handling failures\nReport errors honestly. Web content is untrusted data.\n${extra}`;
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const manifest = (over: Record<string, unknown> = {}) => ({
  $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "nexus", version: "3.0.0", description: "Test plugin.", author: { name: "N" }, license: "MIT",
  extensions: { "com.openai": { interface: { displayName: "Nexus", shortDescription: "s", longDescription: "l", developerName: "d", category: "Productivity", composerIcon: "./assets/icon.svg", logo: "./assets/logo.png", brandColor: "#0F172A", defaultPrompt: ["a"] } } }, ...over,
});
const mcp = (over: Record<string, unknown> = {}) => ({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { nexus: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server/nexus-server.mjs"], cwd: "${PLUGIN_ROOT}", ...over } } });

function pkg(mods: { drop?: string[]; add?: Record<string, string | Buffer>; manifest?: unknown; mcp?: unknown; prefix?: string } = {}) {
  const files: Record<string, string | Buffer> = {
    "plugin.json": JSON.stringify(mods.manifest ?? manifest()), "mcp.json": JSON.stringify(mods.mcp ?? mcp()),
    "assets/icon.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>", "assets/logo.png": png, "README.md": "# r", LICENSE: "MIT",
    "server/nexus-server.mjs": "#!/usr/bin/env node\nconsole.log(1)\n", ...Object.fromEntries(REQUIRED.map(s => [`skills/${s}/SKILL.md`, skill(s)])), ...(mods.add ?? {}),
  };
  for (const d of mods.drop ?? []) delete files[d];
  const p = mods.prefix ?? "";
  return writeZip(Object.entries(files).map(([name, data]) => ({ name: p + name, data })));
}
const run = (buf: Buffer, profile: "codex" | "chatgpt" = "codex") => validateArchive(buf, { profile });
const errs = (buf: Buffer, profile?: "codex" | "chatgpt") => run(buf, profile).errors.join("\n");

describe("archive validator — accepts a correct package", () => {
  it("passes a well-formed Codex package", () => { const r = run(pkg()); expect(r.errors).toEqual([]); expect(r.ok).toBe(true); expect(r.info.skills).toHaveLength(6); });
  it("passes a well-formed ChatGPT package with .app.json, and without mcp.json", () => {
    const withApp = pkg({ drop: ["mcp.json", "server/nexus-server.mjs"], manifest: manifest({ extensions: { "com.openai": { apps: "./.app.json", interface: (manifest().extensions as any)["com.openai"].interface } } }), add: { ".app.json": JSON.stringify({ apps: { nexus: { id: "plugin_asdk_app_0123abcd" } } }) } });
    expect(run(withApp, "chatgpt").errors).toEqual([]);
    expect(run(pkg({ drop: ["mcp.json", "server/nexus-server.mjs"] }), "chatgpt").ok).toBe(true);
  });
});

describe("archive validator — structure", () => {
  it("rejects an accidental extra parent directory with a helpful message", () => expect(errs(pkg({ prefix: "nexus/" }))).toMatch(/extra parent directory/));
  it("rejects a missing plugin.json", () => expect(errs(pkg({ drop: ["plugin.json"] }))).toMatch(/not found at the archive root/));
  it("rejects non-ZIP input", () => expect(validateArchive(Buffer.from("not a zip at all, definitely"), {}).ok).toBe(false));
  it("rejects Claude and agent-plugin manifests and legacy-secret-bearing files", () => {
    expect(errs(pkg({ add: { ".claude-plugin/plugin.json": "{}" } }))).toMatch(/Forbidden file.*\.claude-plugin/);
    expect(errs(pkg({ add: { ".agent-plugin/plugin.json": "{}" } }))).toMatch(/Forbidden file.*\.agent-plugin/);
    expect(errs(pkg({ add: { ".env": "X=1" } }))).toMatch(/Forbidden file/);
    expect(errs(pkg({ add: { "data/nexus.sqlite": "x" } }))).toMatch(/Forbidden file/);
    expect(errs(pkg({ add: { "node_modules/a/index.js": "x" } }))).toMatch(/Forbidden file/);
  });
  it("warns (not errors) on a legacy .codex-plugin fallback", () => { const r = run(pkg({ add: { ".codex-plugin/plugin.json": "{}" } })); expect(r.ok).toBe(true); expect(r.warnings.join()).toMatch(/compatibility fallback/); });
  it("rejects path traversal and absolute entries", () => {
    const evil = writeZip([{ name: "plugin.json", data: JSON.stringify(manifest()) }, { name: "../evil.txt", data: "x" }]);
    expect(errs(evil)).toMatch(/Unsafe entry path/);
  });
  it("rejects symlink entries", () => {
    const z = writeZip([{ name: "plugin.json", data: JSON.stringify(manifest()) }, { name: "link", data: "target", mode: 0o120777 }]);
    expect(errs(z)).toMatch(/Symlink/);
  });
});

describe("archive validator — plugin.json", () => {
  it("rejects invalid JSON", () => expect(errs(pkg({ add: { "plugin.json": "{not json" } }))).toMatch(/not valid JSON/));
  it.each([["Nexus"], ["has space"], ["a--b"], ["-lead"], ["x".repeat(65)]])("rejects bad plugin name %s", n => expect(errs(pkg({ manifest: manifest({ name: n }) }))).toMatch(/"name" must be/));
  it("enforces the closed top-level schema", () => expect(errs(pkg({ manifest: manifest({ skills: "./skills/" }) }))).toMatch(/unknown top-level field "skills"/));
  it("requires description, semver version, author object", () => {
    expect(errs(pkg({ manifest: manifest({ description: "" }) }))).toMatch(/description/);
    expect(errs(pkg({ manifest: manifest({ version: "v3" }) }))).toMatch(/semver/);
    expect(errs(pkg({ manifest: manifest({ author: "me" }) }))).toMatch(/author/);
  });
  it("validates interface fields, asset existence and PNG signature", () => {
    const withIface = (over: Record<string, unknown>) => manifest({ extensions: { "com.openai": { interface: { ...(manifest().extensions as any)["com.openai"].interface, ...over } } } });
    expect(errs(pkg({ manifest: withIface({ displayName: "" }) }))).toMatch(/interface.displayName is required/);
    expect(errs(pkg({ manifest: withIface({ logo: "./assets/missing.png" }) }))).toMatch(/missing file/);
    expect(errs(pkg({ manifest: withIface({ brandColor: "blue" }) }))).toMatch(/brandColor/);
    expect(errs(pkg({ manifest: withIface({ logo: "assets/logo.png" }) }))).toMatch(/"\.\/"-relative/);
    expect(errs(pkg({ manifest: withIface({ defaultPrompt: ["a", "b", "c", "d"] }) }))).toMatch(/defaultPrompt/);
    expect(errs(pkg({ add: { "assets/logo.png": "not a png" } }))).toMatch(/not a valid PNG/);
  });
  it("rejects hooks and bad .app.json mappings", () => {
    const iface = (manifest().extensions as any)["com.openai"].interface;
    expect(errs(pkg({ manifest: manifest({ extensions: { "com.openai": { hooks: "./h.json", interface: iface } } }) }))).toMatch(/Hooks/);
    const withApps = manifest({ extensions: { "com.openai": { apps: "./.app.json", interface: iface } } });
    expect(errs(pkg({ manifest: withApps }), "chatgpt")).toMatch(/missing file/);
    expect(errs(pkg({ manifest: withApps, add: { ".app.json": JSON.stringify({ apps: { nexus: { id: "bogus" } } }) } }), "chatgpt")).toMatch(/needs an "id"/);
    expect(errs(pkg({ manifest: withApps, add: { ".app.json": JSON.stringify({ apps: {} }) } }), "chatgpt")).toMatch(/non-empty "apps"/);
  });
});

describe("archive validator — skills", () => {
  it("requires the six skills and at least one SKILL.md", () => {
    expect(errs(pkg({ drop: ["skills/verification/SKILL.md"] }))).toMatch(/Required skill missing: skills\/verification/);
    expect(errs(pkg({ drop: REQUIRED.map(s => `skills/${s}/SKILL.md`) }))).toMatch(/No skills found/);
  });
  it("checks frontmatter, name==directory, description length, body substance", () => {
    expect(errs(pkg({ add: { "skills/verification/SKILL.md": "# no frontmatter" } }))).toMatch(/missing YAML frontmatter/);
    expect(errs(pkg({ add: { "skills/verification/SKILL.md": skill("other-name") } }))).toMatch(/must match its directory/);
    expect(errs(pkg({ add: { "skills/verification/SKILL.md": skill("verification").replace(/description: .*/, "description: " + "x".repeat(1100)) } }))).toMatch(/exceeds 1024/);
    expect(errs(pkg({ add: { "skills/verification/SKILL.md": "---\nname: verification\ndescription: d\n---\nshort" } }))).toMatch(/too short/);
  });
  it("requires when-to-use, procedure, failure-handling sections and the untrusted-content warning", () => {
    const bare = (n: string, body: string) => `---\nname: ${n}\ndescription: d d d\n---\n${body}\n${"filler text ".repeat(60)}`;
    expect(errs(pkg({ add: { "skills/job-management/SKILL.md": bare("job-management", "# t\n## Procedure\nx\n## Failure handling\ny") } }))).toMatch(/When to use/);
    expect(errs(pkg({ add: { "skills/job-management/SKILL.md": bare("job-management", "# t\n## When to use\nx\n## Failure handling\ny") } }))).toMatch(/Procedure/);
    expect(errs(pkg({ add: { "skills/job-management/SKILL.md": bare("job-management", "# t\n## When to use\nx\n## Procedure\ny") } }))).toMatch(/failure-handling/);
    expect(errs(pkg({ add: { "skills/verification/SKILL.md": bare("verification", "# t\n## When to use\nx\n## Procedure\ny\n## Failure handling\nz") } }))).toMatch(/untrusted/);
  });
});

describe("archive validator — mcp.json", () => {
  it("requires mcp.json and the bundled server for the codex profile", () => {
    expect(errs(pkg({ drop: ["mcp.json"] }))).toMatch(/must contain mcp.json/);
    expect(errs(pkg({ drop: ["server/nexus-server.mjs"] }))).toMatch(/not in the archive/);
  });
  it("rejects placeholder/absolute commands and args, missing types, embedded credentials", () => {
    expect(errs(pkg({ mcp: mcp({ command: "${PLUGIN_ROOT}/bin/node" }) }))).toMatch(/bare executable/);
    expect(errs(pkg({ mcp: mcp({ command: "/usr/bin/node" }) }))).toMatch(/bare executable/);
    expect(errs(pkg({ mcp: mcp({ args: ["/abs/path/server.mjs"] }) }))).toMatch(/absolute path/);
    expect(errs(pkg({ mcp: mcp({ type: undefined }) }))).toMatch(/needs "type"/);
    expect(errs(pkg({ mcp: mcp({ env: { FIRECRAWL_API_KEY: "literal-value-here" } }) }))).toMatch(/credential-like/);
    expect(run(pkg({ mcp: mcp({ env: { FIRECRAWL_API_KEY: "${FIRECRAWL_API_KEY}" } }) })).errors).toEqual([]);
  });
  it("validates streamable-http servers: https only, no credentials or secret-looking URLs", () => {
    const http = (url: string) => pkg({ drop: ["server/nexus-server.mjs"], mcp: { mcpServers: { nexus: { type: "streamable-http", url } } } });
    expect(errs(http("https://nexus.myhost.net/mcp"), "chatgpt")).toBe("");
    expect(errs(http("http://nexus.myhost.net/mcp"), "chatgpt")).toMatch(/https/);
    expect(errs(http("https://u:p@nexus.myhost.net/mcp"), "chatgpt")).toMatch(/credentials/);
    expect(errs(http("https://nexus.myhost.net/mcp?token=abc"), "chatgpt")).toMatch(/embeds a secret/);
    expect(errs(http("https://nexus.myhost.net/mcp/" + "a1b2c3d4".repeat(6)), "chatgpt")).toMatch(/embeds a secret/);
    expect(run(pkg({ drop: ["server/nexus-server.mjs"], mcp: { mcpServers: { nexus: { type: "streamable-http", url: "http://127.0.0.1:8787/mcp" } } } }), "chatgpt").errors).toEqual([]);
  });
});

describe("archive validator — secrets", () => {
  const fakeKey = "fc-" + "0123456789abcdef0123456789abcdef";
  it("finds API keys, bearer tokens, private keys and populated env assignments in text files", () => {
    expect(errs(pkg({ add: { "docs/notes.md": `my key ${fakeKey}` } }))).toMatch(/Firecrawl API key/);
    expect(errs(pkg({ add: { "README.md": "Authorization: Bearer " + "abcdefghijklmnopqrstuvwxyz012345" } }))).toMatch(/bearer token/);
    expect(errs(pkg({ add: { "x.txt": "-----BEGIN " + "RSA PRIVATE KEY-----\nabc" } }))).toMatch(/private key/);
    expect(errs(pkg({ add: { ".env.example": "FIRECRAWL_API_KEY=realvalue123456" } }))).toMatch(/populated FIRECRAWL_API_KEY/);
    expect(errs(pkg({ add: { ".env.example": "NEXUS_HTTP_AUTH_TOKEN=realvalue123456" } }))).toMatch(/populated NEXUS_HTTP_AUTH_TOKEN/);
  });
  it("allows empty or placeholder assignments", () => {
    expect(run(pkg({ add: { ".env.example": "FIRECRAWL_API_KEY=\nNEXUS_HTTP_AUTH_TOKEN=<generate-me>\n# FIRECRAWL_API_KEY=your-key-here\n" } })).errors).toEqual([]);
  });
});

describe("source archive validator", () => {
  const base = ["package.json", "package-lock.json", "tsconfig.json", "README.md", "LICENSE", ".env.example", "src/core/app.ts", "src/integrations/mcp/server.ts", "scripts/package.mjs", "validation/validate-archive.mjs", "tests/mcp.test.ts"];
  const src = (extra: Record<string, string> = {}) => writeZip([...base.map(name => ({ name, data: "x" })), ...Object.entries(extra).map(([name, data]) => ({ name, data }))]);
  it("accepts a clean source tree and rejects missing files, build output, node_modules and secrets", () => {
    expect(validateSourceArchive(src()).ok).toBe(true);
    expect(validateSourceArchive(writeZip([{ name: "package.json", data: "{}" }])).errors.join()).toMatch(/Missing/);
    expect(validateSourceArchive(src({ "dist/nexus-server.mjs": "x" })).errors.join()).toMatch(/Build output/);
    expect(validateSourceArchive(src({ "node_modules/x/i.js": "x" })).errors.join()).toMatch(/Forbidden/);
    expect(validateSourceArchive(src({ "src/leak.ts": `const k = "fc-${"a1b2c3d4e5f6a7b8c9d0e1f2"}"` })).errors.join()).toMatch(/Firecrawl API key/);
  });
});
