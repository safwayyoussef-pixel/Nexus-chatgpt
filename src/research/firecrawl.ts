import { NexusError } from "../core/errors.js";
import { redact } from "../core/secrets.js";
import { classifyHttpStatus, parseRetryAfter } from "../recovery/retry.js";
import type { ResearchProvider, ScrapeOptions, SearchOptions } from "./provider.js";
import type { ScrapedPage, SearchHit } from "./types.js";

export interface FirecrawlOptions {
  apiKey: string | undefined;
  baseUrl: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

const TBS: Record<string, string> = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** First non-empty string among several metadata keys (Firecrawl surfaces OpenGraph/JSON-LD under varying names). */
function pick(meta: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = meta[k];
    const s = Array.isArray(v) ? str(v[0]) : str(v);
    if (s) return s;
  }
  return undefined;
}

function toIsoDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}

export class FirecrawlProvider implements ResearchProvider {
  readonly name = "firecrawl";
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly opts: FirecrawlOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  isConfigured(): boolean { return Boolean(this.opts.apiKey); }

  async search(query: string, o: SearchOptions): Promise<SearchHit[]> {
    const body: Record<string, unknown> = { query, limit: o.limit, sources: ["web"] };
    if (o.recency) body.tbs = TBS[o.recency];
    const payload = await this.post("/v2/search", body, o.signal);
    // v2 groups results by source type under data.web; v1 returned a flat array under data.
    const data = (payload as { data?: unknown }).data;
    let rows: unknown[] = [];
    if (Array.isArray(data)) rows = data;
    else if (data && typeof data === "object" && Array.isArray((data as { web?: unknown[] }).web)) rows = (data as { web: unknown[] }).web;
    const hits: SearchHit[] = [];
    rows.forEach((raw, i) => {
      const r = raw as Record<string, unknown>;
      const url = str(r.url) ?? str((r.metadata as Record<string, unknown> | undefined)?.sourceURL);
      if (!url || !/^https?:\/\//i.test(url)) return;
      const meta = (r.metadata ?? {}) as Record<string, unknown>;
      const publishedAt = toIsoDate(pick(meta, "publishedTime", "article:published_time", "datePublished"));
      hits.push({
        url,
        title: str(r.title) ?? str(meta.title) ?? "Untitled",
        snippet: (str(r.description) ?? str(meta.description) ?? "").slice(0, 1_200),
        position: i,
        provider: this.name,
        ...(publishedAt ? { publishedAt } : {}),
      });
    });
    return hits;
  }

  async scrape(url: string, o: ScrapeOptions): Promise<ScrapedPage> {
    const payload = await this.post(
      "/v2/scrape",
      { url, formats: ["markdown"], onlyMainContent: true, timeout: Math.max(5_000, this.opts.timeoutMs - 5_000) },
      o.signal,
    );
    const data = ((payload as { data?: unknown }).data ?? payload) as Record<string, unknown>;
    const markdown = str(data.markdown) ?? "";
    const meta = (data.metadata ?? {}) as Record<string, unknown>;
    const status = typeof meta.statusCode === "number" ? meta.statusCode : undefined;
    if (status !== undefined && status >= 400) {
      const c = classifyHttpStatus(status);
      throw new NexusError(`Target page responded HTTP ${status}`, { kind: c.kind === "auth" ? "client" : c.kind, retryable: status >= 500 || status === 429, status });
    }
    if (!markdown) throw new NexusError("The page returned no readable content (empty markdown).", { kind: "client", retryable: false });
    const publishedAt = toIsoDate(pick(meta, "publishedTime", "article:published_time", "datePublished", "og:article:published_time"));
    const modifiedAt = toIsoDate(pick(meta, "modifiedTime", "article:modified_time", "dateModified"));
    const title = pick(meta, "title", "og:title");
    const description = pick(meta, "description", "og:description");
    const language = pick(meta, "language");
    const author = pick(meta, "author", "article:author", "og:article:author");
    const siteName = pick(meta, "ogSiteName", "og:site_name");
    const finalUrl = pick(meta, "url", "sourceURL");
    return {
      url,
      markdown: markdown.slice(0, o.maxChars),
      provider: this.name,
      ...(finalUrl ? { finalUrl } : {}),
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(language ? { language } : {}),
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(modifiedAt ? { modifiedAt } : {}),
      ...(siteName ? { siteName } : {}),
      ...(status !== undefined ? { statusCode: status } : {}),
    };
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!this.opts.apiKey) throw new NexusError("FIRECRAWL_API_KEY is not configured.", { kind: "config", hint: "Run `node nexus-server.mjs setup` or set FIRECRAWL_API_KEY." });
    const timeout = AbortSignal.timeout(this.opts.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.fetchImpl(this.opts.baseUrl + path, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: combined,
      });
    } catch (err) {
      if (signal?.aborted) throw err;                                   // caller cancelled
      const e = err as { name?: string };
      if (e?.name === "TimeoutError" || timeout.aborted) {
        throw new NexusError(`Firecrawl request timed out after ${this.opts.timeoutMs}ms`, { kind: "timeout", retryable: true, cause: err });
      }
      throw new NexusError(`Network error contacting Firecrawl: ${redact((err as Error).message)}`, { kind: "network", retryable: true, cause: err });
    }
    if (!res.ok) {
      const detail = redact((await res.text().catch(() => "")).slice(0, 300));
      const c = classifyHttpStatus(res.status);
      const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
      const hint =
        res.status === 401 || res.status === 403 ? "Check FIRECRAWL_API_KEY."
        : res.status === 402 ? "Firecrawl reports insufficient credits."
        : res.status === 429 ? "Firecrawl rate limit hit."
        : undefined;
      throw new NexusError(`Firecrawl HTTP ${res.status}${detail ? `: ${detail}` : ""}`, {
        kind: c.kind, retryable: c.retryable, status: res.status,
        ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
        ...(hint ? { hint } : {}),
      });
    }
    let json: unknown;
    try { json = await res.json(); }
    catch (err) { throw new NexusError("Firecrawl returned a non-JSON response.", { kind: "server", retryable: true, cause: err }); }
    if (json && typeof json === "object" && (json as { success?: unknown }).success === false) {
      const msg = redact(String((json as { error?: unknown }).error ?? "unknown error"));
      throw new NexusError(`Firecrawl reported failure: ${msg}`, { kind: "server", retryable: true });
    }
    return json;
  }
}
