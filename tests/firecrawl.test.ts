import { describe, expect, it } from "vitest";
import { FirecrawlProvider } from "../src/research/firecrawl.js";
import { NexusError } from "../src/core/errors.js";
import { registerSecret } from "../src/core/secrets.js";

const KEY = "fc-super-secret-key-123456";
registerSecret(KEY);
const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
const make = (fetchImpl: typeof fetch, timeoutMs = 2000) => new FirecrawlProvider({ apiKey: KEY, baseUrl: "https://api.firecrawl.dev", timeoutMs, fetchImpl });

describe("FirecrawlProvider.search", () => {
  it("parses the v2 grouped response (data.web) — the shape the v2 starter mishandled", async () => {
    const calls: Array<{ url: string; body: any; headers: any }> = [];
    const p = make((async (url: string, init: any) => { calls.push({ url, body: JSON.parse(init.body), headers: init.headers }); return json({ success: true, data: { web: [{ url: "https://a.com/x", title: "A", description: "desc A" }, { url: "ftp://bad", title: "bad" }, { title: "no url" }] } }); }) as any);
    const hits = await p.search("quantum", { limit: 3, recency: "month" });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ url: "https://a.com/x", title: "A", snippet: "desc A", position: 0, provider: "firecrawl" });
    expect(calls[0]!.url).toBe("https://api.firecrawl.dev/v2/search");
    expect(calls[0]!.body).toMatchObject({ query: "quantum", limit: 3, sources: ["web"], tbs: "qdr:m" });
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${KEY}`);
  });
  it("still accepts the legacy flat array shape", async () => {
    const hits = await make((async () => json({ success: true, data: [{ url: "https://b.com", title: "B", description: "d" }] })) as any).search("q", { limit: 2 });
    expect(hits.map(h => h.url)).toEqual(["https://b.com"]);
  });
  it("returns an empty list (not an error) for zero results", async () => {
    expect(await make((async () => json({ success: true, data: { web: [] } })) as any).search("q", { limit: 2 })).toEqual([]);
  });
});

describe("FirecrawlProvider.scrape", () => {
  it("extracts markdown plus author/date metadata", async () => {
    const p = make((async () => json({ success: true, data: { markdown: "# Hi\nbody text", metadata: { title: "T", author: "Ann", publishedTime: "2026-01-02T03:04:05Z", language: "en", statusCode: 200, ogSiteName: "Site" } } })) as any);
    const page = await p.scrape("https://x.com/a", { maxChars: 1000 });
    expect(page).toMatchObject({ title: "T", author: "Ann", publishedAt: "2026-01-02T03:04:05.000Z", language: "en", siteName: "Site", statusCode: 200 });
    expect(page.markdown).toContain("body text");
  });
  it("truncates to maxChars", async () => {
    const p = make((async () => json({ success: true, data: { markdown: "x".repeat(500), metadata: {} } })) as any);
    expect((await p.scrape("https://x.com", { maxChars: 100 })).markdown).toHaveLength(100);
  });
  it("treats target HTTP 404 as a permanent client error and 503 as retryable", async () => {
    const mk = (statusCode: number) => make((async () => json({ success: true, data: { markdown: "x", metadata: { statusCode } } })) as any);
    await expect(mk(404).scrape("https://x.com", { maxChars: 10 })).rejects.toMatchObject({ kind: "client", retryable: false });
    await expect(mk(503).scrape("https://x.com", { maxChars: 10 })).rejects.toMatchObject({ retryable: true });
  });
  it("errors on empty content instead of pretending success", async () => {
    await expect(make((async () => json({ success: true, data: { markdown: "", metadata: {} } })) as any).scrape("https://x.com", { maxChars: 10 })).rejects.toThrow(/no readable content/);
  });
});

describe("FirecrawlProvider error handling", () => {
  const status = (s: number, headers: Record<string, string> = {}, text = "nope") => make((async () => new Response(text, { status: s, headers })) as any);
  it("401/403 → auth, permanent", async () => {
    await expect(status(401).search("q", { limit: 1 })).rejects.toMatchObject({ kind: "auth", retryable: false, status: 401 });
  });
  it("402 → budget, permanent", async () => {
    await expect(status(402).search("q", { limit: 1 })).rejects.toMatchObject({ kind: "budget", retryable: false });
  });
  it("429 → rate_limit with Retry-After honoured", async () => {
    await expect(status(429, { "retry-after": "7" }).search("q", { limit: 1 })).rejects.toMatchObject({ kind: "rate_limit", retryable: true, retryAfterMs: 7000 });
  });
  it("5xx → retryable server error", async () => {
    await expect(status(502).search("q", { limit: 1 })).rejects.toMatchObject({ kind: "server", retryable: true });
  });
  it("success:false body → retryable failure", async () => {
    await expect(make((async () => json({ success: false, error: "boom" })) as any).search("q", { limit: 1 })).rejects.toThrow(/boom/);
  });
  it("non-JSON 200 body is a server error", async () => {
    await expect(make((async () => new Response("<html>", { status: 200 })) as any).search("q", { limit: 1 })).rejects.toMatchObject({ kind: "server" });
  });
  it("network failure → retryable network error", async () => {
    await expect(make((async () => { throw new TypeError("fetch failed"); }) as any).search("q", { limit: 1 })).rejects.toMatchObject({ kind: "network", retryable: true });
  });
  it("request timeout → retryable timeout error", async () => {
    const slow = ((_u: string, init: any) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(Object.assign(new Error("t"), { name: "TimeoutError" }))))) as any;
    await expect(make(slow, 50).search("q", { limit: 1 })).rejects.toMatchObject({ kind: "timeout", retryable: true });
  });
  it("caller cancellation propagates as an abort, not a provider failure", async () => {
    const ac = new AbortController();
    const slow = ((_u: string, init: any) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))))) as any;
    const pr = make(slow, 5000).search("q", { limit: 1, signal: ac.signal });
    ac.abort();
    await expect(pr).rejects.toMatchObject({ name: "AbortError" });
  });
  it("never leaks the API key in error messages", async () => {
    const p = status(500, {}, `upstream echoed Authorization: Bearer ${KEY} and key ${KEY}`);
    try { await p.search("q", { limit: 1 }); } catch (e) {
      expect((e as Error).message).not.toContain(KEY);
      expect(e).toBeInstanceOf(NexusError);
    }
  });
  it("without a key it refuses locally with a config error", async () => {
    const p = new FirecrawlProvider({ apiKey: undefined, baseUrl: "https://api.firecrawl.dev", timeoutMs: 100, fetchImpl: (async () => { throw new Error("must not be called"); }) as any });
    expect(p.isConfigured()).toBe(false);
    await expect(p.search("q", { limit: 1 })).rejects.toMatchObject({ kind: "config" });
  });
});
