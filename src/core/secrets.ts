/** Secret redaction. Used by the logger and by every error string that leaves the process. */
const PATTERNS: RegExp[] = [
  /\bfc-[A-Za-z0-9_-]{8,}\b/g,                       // Firecrawl keys
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,             // Authorization headers
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,                      // generic provider keys
  /(api[_-]?key|token|secret|password)(["'\s:=]+)([A-Za-z0-9._~+/=-]{8,})/gi,
];

const registered = new Set<string>();

/** Register an exact secret value so it is scrubbed wherever it appears. */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 6) registered.add(value);
}

export function redact(input: string): string {
  let out = input;
  for (const s of registered) out = out.split(s).join("[REDACTED]");
  for (const re of PATTERNS) {
    out = out.replace(re, (m, ...groups) => {
      // keyword=value form keeps the keyword for debuggability
      if (typeof groups[0] === "string" && typeof groups[1] === "string" && typeof groups[2] === "string") {
        return `${groups[0]}${groups[1]}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}

export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as unknown as T;
  if (Array.isArray(value)) return value.map(v => redactDeep(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = /key|token|secret|password|authorization/i.test(k) && typeof v === "string" ? "[REDACTED]" : redactDeep(v);
    }
    return out as T;
  }
  return value;
}

/** Returns a safe description of a key's shape without revealing it. */
export function describeKey(key: string | undefined): { present: boolean; looksValid: boolean; hint: string } {
  if (!key) return { present: false, looksValid: false, hint: "FIRECRAWL_API_KEY is not set." };
  const looksValid = /^fc-[A-Za-z0-9_-]{10,}$/.test(key);
  return {
    present: true,
    looksValid,
    hint: looksValid
      ? `Key present (fc-…${key.slice(-3)}).`
      : "Key is set but does not look like a Firecrawl key (expected fc-…). Check for quotes or whitespace.",
  };
}
