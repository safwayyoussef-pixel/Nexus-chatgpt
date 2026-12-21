import fs from "node:fs";
import { loadConfig, loadEnv, type NexusConfig } from "./config.js";
import { createLogger, type Logger } from "./logger.js";
import { registerSecret } from "./secrets.js";
import { JobManager } from "../jobs/manager.js";
import { JobStore } from "../jobs/store.js";
import { ProviderChain } from "../recovery/fallback.js";
import { CircuitBreaker } from "../recovery/circuit.js";
import { FirecrawlProvider } from "../research/firecrawl.js";
import type { ResearchProvider } from "../research/provider.js";

export const NEXUS_VERSION = "3.0.0";

export class RateWindow {
  private hits: number[] = [];
  constructor(private readonly max: number, private readonly windowMs = 3_600_000, private readonly clock: () => number = Date.now) {}
  tryTake(): { ok: boolean; retryAfterMs: number } {
    const now = this.clock();
    this.hits = this.hits.filter(t => now - t < this.windowMs);
    if (this.hits.length >= this.max) return { ok: false, retryAfterMs: this.windowMs - (now - this.hits[0]!) };
    this.hits.push(now);
    return { ok: true, retryAfterMs: 0 };
  }
}

export interface NexusApp {
  config: NexusConfig;
  logger: Logger;
  store: JobStore;
  chain: ProviderChain;
  manager: JobManager;
  adhoc: RateWindow;
  mode: "stdio" | "http" | "test";
  close(): Promise<void>;
}

export interface AppOptions {
  config?: NexusConfig;
  providers?: ResearchProvider[];          // tests inject mocks; production uses Firecrawl
  mode?: NexusApp["mode"];
  startManager?: boolean;
  logger?: Logger;
  fetchImpl?: typeof fetch;
}

/** Wire the shared core. Both the stdio and HTTP transports call this once per process. */
export function createApp(opts: AppOptions = {}): NexusApp {
  const config = opts.config ?? loadConfig(loadEnv());
  registerSecret(config.firecrawlApiKey);
  const logger = opts.logger ?? createLogger(config.logLevel);
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(config.outputDir, { recursive: true, mode: 0o700 });
  const store = new JobStore(config.dbPath);
  const providers = opts.providers ?? [new FirecrawlProvider({ apiKey: config.firecrawlApiKey, baseUrl: config.firecrawlBaseUrl, timeoutMs: config.requestTimeoutMs, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) })];
  const chain = new ProviderChain(providers, () => new CircuitBreaker(config.circuitThreshold, config.circuitCooldownMs));
  const manager = new JobManager({ config, store, chain, logger });
  if (opts.startManager !== false) manager.start();
  return {
    config, logger, store, chain, manager, adhoc: new RateWindow(config.adhocCallsPerHour), mode: opts.mode ?? "stdio",
    async close() { await manager.stop(); store.close(); },
  };
}
