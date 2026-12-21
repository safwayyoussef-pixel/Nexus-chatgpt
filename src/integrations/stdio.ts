import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { NexusApp } from "../core/app.js";
import { createNexusServer } from "./mcp/server.js";

/** Local transport used by Codex and the ChatGPT desktop app. stdout carries protocol frames only; logs go to stderr. */
export async function runStdio(app: NexusApp): Promise<void> {
  const server = createNexusServer(app);
  const transport = new StdioServerTransport();
  let closing = false;
  const shutdown = async (why: string) => {
    if (closing) return;
    closing = true;
    app.logger.info("shutting down", { why });
    try { await app.close(); } catch (e) { app.logger.error("error during shutdown", { error: String(e) }); }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.stdin.on("end", () => void shutdown("stdin closed"));
  process.stdin.on("close", () => void shutdown("stdin closed"));
  await server.connect(transport);
  app.logger.info("nexus ready (stdio)", { version: "3.0.0" });
}
