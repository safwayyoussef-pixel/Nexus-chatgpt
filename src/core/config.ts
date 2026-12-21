import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerSecret } from "./secrets.js";
import type { LogLevel } from "./logger.js";

export interface NexusConfig {
  firecrawlApiKey: string | undefined;
  firecrawlBaseUrl: string;
  dataDir: string;
  dbPath: string;
  outputDir: string;
  // research limits
  maxQueriesPerJob: number;
  maxPagesPerJob: number;
  maxResultsPerQuery: number;
  maxConcurrentInvestigations: number;   // tracks in parallel within one job
  maxConcurrentRequests: number;         // provider requests in flight per job
  maxConcurrentJobs: number;             // jobs executing at once in this process
  maxRetries: number;
  requestTimeoutMs: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  circuitThreshold: number;              // consecutive provider failures before the breaker opens
  circuitCooldownMs: number;
  maxCreditsPerJob: number;              // API usage budget (estimated credits)
  creditCostSearch: number;
  creditCostScrape: number;
  maxPageChars: number;
  jobMaxAttempts: number;
  jobRetryBaseDelayMs: number;           // wait before a job-level retry (doubles each attempt)
  jobTimeoutMs: number;
  reuseCompletedWithinHours: number;
  // job system
  leaseMs: number;
  pollIntervalMs: number;
  // http transport
  httpHost: string;
  httpPort: number;
  httpAuthToken: string | undefined;
  httpAllowedOrigins: string[];
  httpRateLimitPerMinute: number;
  httpMaxBodyBytes: number;
  // deliverables
  maxDeliverableBytes: number;
  adhocCallsPerHour: number;             // cap on nexus_search / nexus_scrape calls
  logLevel: LogLevel;
}

type Env = Record<string, string | undefined>;

function parseDotenv(text: string): Env {
  const out: Env = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (/^[A-Z_][A-Z0-9_]*$/i.test(key)) out[key] = val;
  }
  return out;
}

/** Candidate env files in priority order (earlier wins; real process env always wins over files). */
export function envFileCandidates(env: Env = process.env): string[] {
  const list: string[] = [];
  if (env.NEXUS_ENV_FILE) list.push(env.NEXUS_ENV_FILE);
  if (env.NEXUS_DATA_DIR) list.push(path.join(env.NEXUS_DATA_DIR, "nexus.env"));
  list.push(path.join(os.homedir(), ".nexus", ".env"));
  list.push(path.resolve(".env"));
  return list;
}

/** Merge env files under the process environment. Never overrides variables that are already set. */
export function loadEnv(base: Env = process.env, files: string[] = envFileCandidates(base)): Env {
  const merged: Env = {};
  for (const f of [...files].reverse()) {
    try {
      if (fs.existsSync(f)) Object.assign(merged, parseDotenv(fs.readFileSync(f, "utf8")));
    } catch { /* unreadable env file is ignored; health reports missing key */ }
  }
  for (const [k, v] of Object.entries(base)) if (v !== undefined && v !== "") merged[k] = v;
  return merged;
}

function int(env: Env, key: string, def: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number, got "${raw}"`);
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function loadConfig(env: Env = loadEnv()): NexusConfig {
  const dataDir = path.resolve(env.NEXUS_DATA_DIR ?? path.join(os.homedir(), ".nexus", "data"));
  const key = env.FIRECRAWL_API_KEY?.trim() || undefined;
  registerSecret(key);
  registerSecret(env.NEXUS_HTTP_AUTH_TOKEN);
  const level = (env.NEXUS_LOG_LEVEL ?? "info") as LogLevel;
  if (!["debug", "info", "warn", "error", "silent"].includes(level)) throw new Error(`NEXUS_LOG_LEVEL invalid: ${level}`);

  const base = (env.FIRECRAWL_BASE_URL ?? "https://api.firecrawl.dev").replace(/\/+$/, "");
  let parsed: URL;
  try { parsed = new URL(base); } catch { throw new Error(`FIRECRAWL_BASE_URL is not a valid URL: ${base}`); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !loopback) throw new Error("FIRECRAWL_BASE_URL must use https:// (http is only allowed for localhost).");

  return {
    firecrawlApiKey: key,
    firecrawlBaseUrl: base,
    dataDir,
    dbPath: path.resolve(env.NEXUS_DB_PATH ?? path.join(dataDir, "nexus.sqlite")),
    outputDir: path.resolve(env.NEXUS_OUTPUT_DIR ?? path.join(dataDir, "output")),
    maxQueriesPerJob: int(env, "NEXUS_MAX_QUERIES", 16, 1, 60),
    maxPagesPerJob: int(env, "NEXUS_MAX_PAGES", 10, 0, 60),
    maxResultsPerQuery: int(env, "NEXUS_MAX_RESULTS_PER_QUERY", 6, 1, 20),
    maxConcurrentInvestigations: int(env, "NEXUS_MAX_CONCURRENT_INVESTIGATIONS", 4, 1, 8),
    maxConcurrentRequests: int(env, "NEXUS_MAX_CONCURRENT_REQUESTS", 4, 1, 12),
    maxConcurrentJobs: int(env, "NEXUS_MAX_CONCURRENT_JOBS", 2, 1, 6),
    maxRetries: int(env, "NEXUS_MAX_RETRIES", 3, 0, 8),
    requestTimeoutMs: int(env, "NEXUS_REQUEST_TIMEOUT_MS", 45_000, 1_000, 180_000),
    retryBaseDelayMs: int(env, "NEXUS_RETRY_BASE_DELAY_MS", 700, 10, 30_000),
    retryMaxDelayMs: int(env, "NEXUS_RETRY_MAX_DELAY_MS", 30_000, 10, 300_000),
    circuitThreshold: int(env, "NEXUS_CIRCUIT_THRESHOLD", 8, 2, 100),
    circuitCooldownMs: int(env, "NEXUS_CIRCUIT_COOLDOWN_MS", 15_000, 50, 600_000),
    maxCreditsPerJob: int(env, "NEXUS_MAX_CREDITS_PER_JOB", 60, 1, 5_000),
    creditCostSearch: int(env, "NEXUS_CREDIT_COST_SEARCH", 2, 0, 50),
    creditCostScrape: int(env, "NEXUS_CREDIT_COST_SCRAPE", 1, 0, 50),
    maxPageChars: int(env, "NEXUS_MAX_PAGE_CHARS", 16_000, 1_000, 200_000),
    jobMaxAttempts: int(env, "NEXUS_JOB_MAX_ATTEMPTS", 3, 1, 10),
    jobRetryBaseDelayMs: int(env, "NEXUS_JOB_RETRY_BASE_DELAY_MS", 15_000, 10, 600_000),
    jobTimeoutMs: int(env, "NEXUS_JOB_TIMEOUT_MS", 20 * 60_000, 100, 6 * 3_600_000),
    reuseCompletedWithinHours: int(env, "NEXUS_REUSE_COMPLETED_HOURS", 24, 0, 24 * 30),
    leaseMs: int(env, "NEXUS_LEASE_MS", 60_000, 300, 600_000),
    pollIntervalMs: int(env, "NEXUS_POLL_INTERVAL_MS", 1_000, 50, 60_000),
    httpHost: env.NEXUS_HTTP_HOST ?? "127.0.0.1",
    httpPort: int(env, "NEXUS_HTTP_PORT", 8787, 1, 65_535),
    httpAuthToken: env.NEXUS_HTTP_AUTH_TOKEN?.trim() || undefined,
    httpAllowedOrigins: (env.NEXUS_HTTP_ALLOWED_ORIGINS ?? "https://chatgpt.com,https://chat.openai.com").split(",").map(s => s.trim()).filter(Boolean),
    httpRateLimitPerMinute: int(env, "NEXUS_HTTP_RATE_LIMIT_PER_MINUTE", 120, 1, 100_000),
    httpMaxBodyBytes: int(env, "NEXUS_HTTP_MAX_BODY_BYTES", 1_000_000, 1_000, 20_000_000),
    maxDeliverableBytes: int(env, "NEXUS_MAX_DELIVERABLE_BYTES", 10_000_000, 1_000, 200_000_000),
    adhocCallsPerHour: int(env, "NEXUS_ADHOC_CALLS_PER_HOUR", 60, 1, 10_000),
    logLevel: level,
  };
}

export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" || /^127\./.test(host);
}
