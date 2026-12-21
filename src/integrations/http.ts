import http from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { NEXUS_VERSION, type NexusApp } from "../core/app.js";
import { configError } from "../core/errors.js";
import { isLoopbackHost } from "../core/config.js";
import { createNexusServer } from "./mcp/server.js";

const digest = (s: string) => createHash("sha256").update(s).digest();
const safeEqual = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

export interface HttpHandle { server: http.Server; port: number; close(): Promise<void> }

/** Fixed-window per-IP limiter (cheap; sufficient to blunt abuse of a credit-spending endpoint). */
class IpLimiter {
  private w = new Map<string, { n: number; reset: number }>();
  constructor(private readonly max: number) {}
  take(ip: string, now = Date.now()): boolean {
    const e = this.w.get(ip);
    if (!e || now >= e.reset) { this.w.set(ip, { n: 1, reset: now + 60_000 }); if (this.w.size > 5_000) this.w.clear(); return true; }
    return ++e.n <= this.max;
  }
}

function json(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra });
  res.end(JSON.stringify(body));
}
const rpcError = (res: http.ServerResponse, status: number, code: number, message: string) => json(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });

async function readBody(req: http.IncomingMessage, max: number): Promise<{ ok: true; body: unknown } | { ok: false; status: number; message: string }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) return { ok: false, status: 413, message: `Request body exceeds ${max} bytes` };
    chunks.push(c as Buffer);
  }
  try { return { ok: true, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined }; }
  catch { return { ok: false, status: 400, message: "Body is not valid JSON" }; }
}

/**
 * Hosted transport for ChatGPT web/mobile (streamable HTTP, stateless: all state lives in SQLite).
 * Auth: `Authorization: Bearer <NEXUS_HTTP_AUTH_TOKEN>` or the token as a path segment (/mcp/<token>) for clients that
 * can only be given a URL. Refuses to bind a non-loopback address without a token.
 */
export async function runHttp(app: NexusApp, opts: { host?: string; port?: number } = {}): Promise<HttpHandle> {
  const cfg = app.config;
  const host = opts.host ?? cfg.httpHost;
  const port = opts.port ?? cfg.httpPort;
  const token = cfg.httpAuthToken;
  if (!isLoopbackHost(host) && !token) throw configError(`Refusing to listen on ${host} without authentication.`, "Set NEXUS_HTTP_AUTH_TOKEN to a long random string (>= 24 chars), or bind to 127.0.0.1 and put a TLS reverse proxy / tunnel in front.");
  if (token && token.length < 24) throw configError("NEXUS_HTTP_AUTH_TOKEN is too short (minimum 24 characters).", "Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"");
  const limiter = new IpLimiter(cfg.httpRateLimitPerMinute);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const ip = req.socket.remoteAddress ?? "unknown";
      if (url.pathname === "/healthz") return json(res, 200, { status: "ok", name: "nexus", version: NEXUS_VERSION });
      const m = url.pathname.match(/^\/mcp(?:\/([^/]+))?\/?$/);
      if (!m) return json(res, 404, { error: "Not found. The MCP endpoint is /mcp." });
      if (!limiter.take(ip)) return json(res, 429, { error: "Too many requests" }, { "Retry-After": "60" });
      const origin = req.headers.origin;
      if (origin && !cfg.httpAllowedOrigins.includes(origin) && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return json(res, 403, { error: "Origin not allowed" });
      if (token) {
        const auth = req.headers.authorization ?? "";
        const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        const pathTok = m[1] ?? "";
        if (!(bearer && safeEqual(bearer, token)) && !(pathTok && safeEqual(decodeURIComponent(pathTok), token))) {
          app.logger.warn("unauthorized MCP request", { ip });
          return json(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": 'Bearer realm="nexus"' });
        }
      } else if (m[1]) return json(res, 404, { error: "Not found" });
      if (req.method !== "POST") return rpcError(res, 405, -32000, "Method not allowed (stateless server: use POST).");
      const body = await readBody(req, cfg.httpMaxBodyBytes);
      if (!body.ok) return json(res, body.status, { error: body.message });
      const mcp = createNexusServer(app);
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      res.on("close", () => { void transport.close(); void mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body.body);
    } catch (err) {
      app.logger.error("http handler error", { error: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) rpcError(res, 500, -32603, "Internal server error");
    }
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 20_000;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, host, () => resolve()); });
  const actual = (server.address() as { port: number }).port;
  app.logger.info("nexus ready (http)", { host, port: actual, auth: token ? "token" : "none (loopback only)" });
  return { server, port: actual, close: () => new Promise<void>(r => server.close(() => r())) };
}
