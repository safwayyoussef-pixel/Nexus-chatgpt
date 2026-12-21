import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { loadConfig, loadEnv, envFileCandidates, isLoopbackHost } from "../src/core/config.js";
import { createLogger } from "../src/core/logger.js";
import { describeKey, redact, redactDeep, registerSecret } from "../src/core/secrets.js";
import { upsertEnvVar } from "../src/integrations/cli.js";
import { tmpDir } from "./helpers.js";

describe("secret handling", () => {
  it("redacts known key shapes and registered secrets everywhere", () => {
    registerSecret("my-custom-secret-value");
    // Secret-shaped fixtures are assembled at runtime so the source tree contains no secret-looking literals.
    const fc = "fc-" + "abcdef1234567890", bearer = "abcdefghij" + "klmnop12345", sk = "sk-" + "abcdefghijklmnopqrstuv";
    const out = redact(`key=${fc} Authorization: Bearer ${bearer} x my-custom-secret-value ${sk} api_key: "hunter2hunter2"`);
    for (const s of [fc, bearer, "my-custom-secret-value", sk, "hunter2hunter2"]) expect(out).not.toContain(s);
    expect(redactDeep({ FIRECRAWL_API_KEY: "fc-zzzzzzzzzzzz", nested: { token: "t0k3n", ok: "fine fc-aaaaaaaaaaaaaa" } })).toEqual({ FIRECRAWL_API_KEY: "[REDACTED]", nested: { token: "[REDACTED]", ok: "fine [REDACTED]" } });
  });
  it("the logger never emits credentials and only writes to the injected sink (stderr in production)", () => {
    registerSecret("fc-loggerleaktest1234");
    const lines: string[] = [];
    const log = createLogger("debug", { component: "x" }, l => lines.push(l));
    const bearerTok = "verylongbearer" + "tokenvalue123";
    log.info("calling with fc-loggerleaktest1234", { header: `Bearer ${bearerTok}`, nested: { k: "fc-loggerleaktest1234" } });
    log.error("boom", { cyc: (() => { const a: any = {}; a.a = a; return a; })() });
    expect(lines.join("\n")).not.toMatch(/fc-loggerleaktest1234|verylongbearertokenvalue123/);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: "info", component: "x" });
    expect(lines).toHaveLength(2);                                          // unserializable data degrades gracefully
    const quiet: string[] = [];
    createLogger("warn", {}, l => quiet.push(l)).info("hidden");
    expect(quiet).toHaveLength(0);
  });
  it("describeKey reveals only presence/shape and the last 3 characters", () => {
    expect(describeKey(undefined)).toMatchObject({ present: false, looksValid: false });
    expect(describeKey("not-a-key")).toMatchObject({ present: true, looksValid: false });
    const d = describeKey("fc-0123456789abcdef");
    expect(d.looksValid).toBe(true); expect(d.hint).not.toContain("0123456789"); expect(d.hint).toContain("def");
  });
});

describe("configuration", () => {
  it("applies bounded defaults and clamps out-of-range values", () => {
    const c = loadConfig({ NEXUS_DATA_DIR: tmpDir(), NEXUS_MAX_QUERIES: "9999", NEXUS_MAX_RETRIES: "-5", NEXUS_REQUEST_TIMEOUT_MS: "1" });
    expect(c.maxQueriesPerJob).toBe(60); expect(c.maxRetries).toBe(0); expect(c.requestTimeoutMs).toBe(1000);
    expect(c.firecrawlApiKey).toBeUndefined(); expect(c.httpHost).toBe("127.0.0.1"); expect(c.maxConcurrentInvestigations).toBe(4);
  });
  it("rejects malformed values with a clear message", () => {
    expect(() => loadConfig({ NEXUS_DATA_DIR: tmpDir(), NEXUS_MAX_PAGES: "lots" })).toThrow(/NEXUS_MAX_PAGES must be a number/);
    expect(() => loadConfig({ NEXUS_DATA_DIR: tmpDir(), NEXUS_LOG_LEVEL: "chatty" })).toThrow(/NEXUS_LOG_LEVEL/);
    expect(() => loadConfig({ NEXUS_DATA_DIR: tmpDir(), FIRECRAWL_BASE_URL: "http://api.example.com" })).toThrow(/https/);
    expect(() => loadConfig({ NEXUS_DATA_DIR: tmpDir(), FIRECRAWL_BASE_URL: "not a url" })).toThrow(/valid URL/);
    expect(loadConfig({ NEXUS_DATA_DIR: tmpDir(), FIRECRAWL_BASE_URL: "http://localhost:3002/" }).firecrawlBaseUrl).toBe("http://localhost:3002");
  });
  it("trims whitespace around API keys", () => {
    expect(loadConfig({ NEXUS_DATA_DIR: tmpDir(), FIRECRAWL_API_KEY: "  fc-abcdefghijk1  " }).firecrawlApiKey).toBe("fc-abcdefghijk1");
  });
  it("env files fill gaps but never override real environment variables", () => {
    const d = tmpDir();
    const f = path.join(d, "x.env");
    fs.writeFileSync(f, "# comment\nFIRECRAWL_API_KEY=\"fc-fromfile12345\"\nexport NEXUS_MAX_PAGES=3\nBADLINE\nNEXUS_MAX_QUERIES='7'\n");
    const env = loadEnv({ NEXUS_MAX_PAGES: "9" }, [f]);
    expect(env.FIRECRAWL_API_KEY).toBe("fc-fromfile12345"); expect(env.NEXUS_MAX_PAGES).toBe("9"); expect(env.NEXUS_MAX_QUERIES).toBe("7");
    expect(loadEnv({}, [path.join(d, "missing.env")])).toEqual({});
    expect(envFileCandidates({ NEXUS_ENV_FILE: "/a/b.env", NEXUS_DATA_DIR: "/d" })).toEqual(["/a/b.env", "/d/nexus.env", path.join(os.homedir(), ".nexus", ".env"), path.resolve(".env")]);
  });
  it("`setup` writes keys to a 0600 file and preserves other settings", () => {
    const f = path.join(tmpDir(), "sub", ".env");
    upsertEnvVar(f, "NEXUS_MAX_PAGES", "5");
    upsertEnvVar(f, "FIRECRAWL_API_KEY", "fc-first1234567");
    upsertEnvVar(f, "FIRECRAWL_API_KEY", "fc-second123456");
    expect(fs.readFileSync(f, "utf8")).toBe("NEXUS_MAX_PAGES=5\nFIRECRAWL_API_KEY=fc-second123456\n");
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
  });
  it("identifies loopback hosts", () => {
    for (const h of ["127.0.0.1", "localhost", "::1", "127.5.5.5"]) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ["0.0.0.0", "192.168.1.5", "example.com"]) expect(isLoopbackHost(h)).toBe(false);
  });
  it("database and output directories are created private (0700/0600)", async () => {
    const { createApp } = await import("../src/core/app.js");
    const { silentLogger } = await import("../src/core/logger.js");
    const { MockProvider } = await import("./helpers.js");
    const cfg = loadConfig({ NEXUS_DATA_DIR: path.join(tmpDir(), "data"), NEXUS_LOG_LEVEL: "silent" });
    const app = createApp({ config: cfg, providers: [new MockProvider()], mode: "test", logger: silentLogger, startManager: false });
    expect(fs.statSync(cfg.dataDir).mode & 0o777).toBe(0o700); expect(fs.statSync(cfg.dbPath).mode & 0o777).toBe(0o600);
    await app.close();
  });
});
