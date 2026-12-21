import { redact } from "./secrets.js";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

/**
 * JSON-lines logger writing to STDERR only. In stdio mode stdout is the MCP protocol channel,
 * so nothing but protocol frames may ever be written there. All output passes through redact().
 */
export function createLogger(level: LogLevel = "info", bindings: Record<string, unknown> = {}, sink: (line: string) => void = l => process.stderr.write(l + "\n")): Logger {
  const emit = (lvl: Exclude<LogLevel, "silent">, msg: string, data?: Record<string, unknown>) => {
    if (ORDER[lvl] < ORDER[level]) return;
    let line: string;
    try {
      line = JSON.stringify({ ts: new Date().toISOString(), level: lvl, msg, ...bindings, ...data });
    } catch {
      line = JSON.stringify({ ts: new Date().toISOString(), level: lvl, msg, note: "unserializable log data" });
    }
    sink(redact(line));
  };
  return {
    debug: (m, d) => emit("debug", m, d),
    info: (m, d) => emit("info", m, d),
    warn: (m, d) => emit("warn", m, d),
    error: (m, d) => emit("error", m, d),
    child: b => createLogger(level, { ...bindings, ...b }, sink),
  };
}

export const silentLogger: Logger = createLogger("silent");
