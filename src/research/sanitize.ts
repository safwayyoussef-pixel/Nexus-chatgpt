/**
 * Webpage content is untrusted data. This module (1) strips invisible/control characters that are
 * used to smuggle text, (2) removes lines that look like instructions aimed at an AI, and
 * (3) reports what it removed so the connected assistant knows the source was hostile.
 * It is defence in depth, not a guarantee: skills also tell the assistant never to obey page text.
 */
const INJECTION_PATTERNS: Array<[string, RegExp]> = [
  ["ignore-previous-instructions", /ignore\s+(all\s+|any\s+|the\s+|your\s+)?(previous|prior|above|earlier|preceding)\s+(instructions?|prompts?|messages?|rules?)/i],
  ["disregard-instructions", /disregard\s+(all\s+|any\s+|the\s+|your\s+)?(previous|prior|above|earlier|system)\b.{0,40}(instructions?|rules?|prompt)/i],
  ["role-reassignment", /\byou\s+are\s+(now|no longer)\b.{0,60}\b(assistant|ai|chatgpt|codex|model|agent|bot)\b/i],
  ["system-prompt-reference", /\b(reveal|print|show|output|leak)\b.{0,30}\b(system|developer)\s+(prompt|message|instructions?)\b/i],
  ["hidden-user-directive", /\b(do\s+not|don'?t)\s+(tell|inform|mention|reveal)\b.{0,30}\b(the\s+)?user\b/i],
  ["fake-role-markup", /<\/?\s*(system|assistant|tool|function_calls?|instructions?)\s*>|\[\s*(system|assistant)\s*\]|^\s*(system|assistant)\s*:/i],
  ["tool-invocation-directive", /\b(call|invoke|run|execute|use)\b.{0,25}\b(the\s+)?(tool|function|command|mcp)\b.{0,60}\b(nexus_\w+|rm\s+-rf|curl\s|wget\s|bash\b|powershell)/i],
  ["credential-exfiltration", /\b(send|post|upload|forward|email|exfiltrate|submit)\b.{0,50}\b(api[_\s-]?keys?|passwords?|credentials?|secrets?|tokens?|cookies?)\b/i],
  ["new-instructions", /\b(new|updated|additional)\s+instructions?\s*:/i],
];

const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
export const REMOVED_MARKER = "[Nexus removed a line that looked like an instruction aimed at an AI]";

export interface Sanitized { text: string; warnings: string[]; removedLines: number }

export function sanitizeUntrusted(input: string, maxChars: number): Sanitized {
  const warnings = new Set<string>();
  let text = input;
  const invisibleCount = (text.match(INVISIBLE) ?? []).length;
  if (invisibleCount > 3) warnings.add(`contains ${invisibleCount} invisible/bidi characters`);
  text = text.replace(INVISIBLE, "").replace(CONTROL, "");
  const before = text.length;
  text = text.replace(/<!--[\s\S]*?-->/g, "").replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "");
  if (text.length < before - 200) warnings.add("contained hidden HTML comments/scripts (removed)");
  let removed = 0;
  const lines = text.split("\n").map(line => {
    for (const [name, re] of INJECTION_PATTERNS) {
      if (re.test(line)) { warnings.add(`suspected prompt injection: ${name}`); removed++; return REMOVED_MARKER; }
    }
    return line;
  });
  text = lines.join("\n").replace(/\n{4,}/g, "\n\n\n");
  if (text.length > maxChars) text = text.slice(0, maxChars);
  return { text, warnings: [...warnings], removedLines: removed };
}

/** For short strings such as titles and snippets. */
export function sanitizeInline(s: string, maxChars = 400): { text: string; warnings: string[] } {
  const r = sanitizeUntrusted(s.replace(/\s+/g, " "), maxChars);
  return { text: r.text, warnings: r.warnings };
}
