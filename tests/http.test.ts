import { afterEach, describe, expect, it } from "vitest";
import { runHttp, type HttpHandle } from "../src/integrations/http.js";
import { createApp } from "../src/core/app.js";
import { silentLogger } from "../src/core/logger.js";
import { MockProvider, testConfig } from "./helpers.js";

const TOKEN = "a".repeat(8) + "b".repeat(8) + "c".repeat(16);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!().catch(() => {}); });

async function start(env: Record<string, string> = {}, opts: { host?: string } = {}) {
  const config = testConfig({ NEXUS_HTTP_PORT: "1", ...env });
  const app = createApp({ config, providers: [new MockProvider()], mode: "http", logger: silentLogger, startManager: false });
  let h: HttpHandle | undefined;
  closers.push(async () => { await h?.close(); await app.close(); });
  h = await runHttp(app, { port: 0, host: opts.host ?? "127.0.0.1" });
  return { h, base: `http://127.0.0.1:${h.port}`, app };
}
const rpc = (method: string, params: unknown = {}, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const init = rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
const H = { "content-type": "application/json", accept: "application/json, text/event-stream" };

describe("hosted (streamable HTTP) transport", () => {
  it("serves MCP initialize, tools/list and tool calls over POST /mcp (no auth, loopback)", async () => {
    const { base } = await start();
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: H, body: init });
    expect(r.status).toBe(200);
    expect((await r.json()).result.serverInfo.name).toBe("nexus");
    const l = await fetch(`${base}/mcp`, { method: "POST", headers: H, body: rpc("tools/list", {}, 2) });
    expect((await l.json()).result.tools).toHaveLength(16);
    const c = await fetch(`${base}/mcp`, { method: "POST", headers: H, body: rpc("tools/call", { name: "nexus_health", arguments: {} }, 3) });
    const body = await c.json();
    expect(JSON.parse(body.result.content[0].text).transport).toBe("http");
    expect(JSON.parse(body.result.content[0].text).background_execution).toMatch(/hosted/);
  });
  it("/healthz is public and reveals nothing sensitive", async () => {
    const { base } = await start({ NEXUS_HTTP_AUTH_TOKEN: TOKEN });
    const r = await fetch(`${base}/healthz`);
    expect(await r.json()).toEqual({ status: "ok", name: "nexus", version: "3.0.0" });
  });
  it("requires the token when configured: 401 without, bearer header or path token accepted, wrong token rejected", async () => {
    const { base } = await start({ NEXUS_HTTP_AUTH_TOKEN: TOKEN });
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: H, body: init })).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { ...H, authorization: "Bearer " + "wrongtoken".repeat(3) }, body: init })).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { ...H, authorization: `Bearer ${TOKEN}` }, body: init })).status).toBe(200);
    expect((await fetch(`${base}/mcp/${TOKEN}`, { method: "POST", headers: H, body: init })).status).toBe(200);
    expect((await fetch(`${base}/mcp/${TOKEN}x`, { method: "POST", headers: H, body: init })).status).toBe(401);
    const unauth = await fetch(`${base}/mcp`, { method: "POST", headers: H, body: init });
    expect(unauth.headers.get("www-authenticate")).toMatch(/Bearer/);
  });
  it("refuses to listen on a non-loopback address without a token, and rejects weak tokens", async () => {
    const config = testConfig();
    const app = createApp({ config, providers: [new MockProvider()], mode: "http", logger: silentLogger, startManager: false });
    closers.push(() => app.close());
    await expect(runHttp(app, { host: "0.0.0.0", port: 0 })).rejects.toThrow(/without authentication/);
    const weak = createApp({ config: testConfig({ NEXUS_HTTP_AUTH_TOKEN: "short" }, config.dataDir + "-w"), providers: [new MockProvider()], mode: "http", logger: silentLogger, startManager: false });
    closers.push(() => weak.close());
    await expect(runHttp(weak, { host: "127.0.0.1", port: 0 })).rejects.toThrow(/too short/);
  });
  it("blocks browser origins that are not allow-listed (DNS-rebinding / CSRF defence) but allows ChatGPT", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { ...H, origin: "https://evil.example" }, body: init })).status).toBe(403);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { ...H, origin: "https://chatgpt.com" }, body: init })).status).toBe(200);
  });
  it("rejects non-POST methods, bad JSON, oversized bodies, and unknown paths", async () => {
    const { base } = await start({ NEXUS_HTTP_MAX_BODY_BYTES: "2000" });
    expect((await fetch(`${base}/mcp`, { method: "GET", headers: H })).status).toBe(405);
    expect((await fetch(`${base}/mcp`, { method: "DELETE", headers: H })).status).toBe(405);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: H, body: "{not json" })).status).toBe(400);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: H, body: JSON.stringify({ pad: "x".repeat(5000) }) })).status).toBe(413);
    expect((await fetch(`${base}/other`)).status).toBe(404);
    expect((await fetch(`${base}/mcp/sometoken`, { method: "POST", headers: H, body: init })).status).toBe(404);   // path token only meaningful when auth is configured
  });
  it("rate-limits per client", async () => {
    const { base } = await start({ NEXUS_HTTP_RATE_LIMIT_PER_MINUTE: "5" });
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await fetch(`${base}/mcp`, { method: "POST", headers: H, body: init })).status);
    expect(statuses.filter(s => s === 200)).toHaveLength(5); expect(statuses.filter(s => s === 429).length).toBe(3);
  });
  it("never echoes the token in error bodies", async () => {
    const { base } = await start({ NEXUS_HTTP_AUTH_TOKEN: TOKEN });
    const r = await fetch(`${base}/mcp/${TOKEN}x`, { method: "POST", headers: H, body: init });
    expect(await r.text()).not.toContain(TOKEN);
  });
});
