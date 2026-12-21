const STOP = new Set(("a an the and or but if then else of to in on at by for from with without within into onto over under about above after before between among through during as is are was were be been being am do does did done have has had having it its this that these those there here what which who whom whose when where why how can could may might must shall should will would not no nor so than too very also just only more most other some such any each every both few many much own same their they them he she his her we our you your i me my us one two ").split(/\s+/).filter(Boolean));
export const NEGATORS = new Set(["not", "no", "never", "none", "neither", "nor", "cannot", "cant", "wont", "didnt", "doesnt", "isnt", "wasnt", "arent", "hasnt", "havent", "denied", "denies", "false", "untrue", "debunked", "without", "fails", "failed"]);

export function stem(w: string): string {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

export function words(text: string): string[] {
  return (text.toLowerCase().replace(/['’]/g, "").match(/[\p{L}\p{N}]+/gu) ?? []);
}

/** Content tokens: lowercase, stopword-free, stemmed, negators and pure numbers removed. */
export function contentTokens(text: string): string[] {
  return words(text).filter(w => !STOP.has(w) && !NEGATORS.has(w) && !/^\d+$/.test(w) && w.length > 1).map(stem);
}

export function jaccard(a: Iterable<string>, b: Iterable<string>): number {
  const A = new Set(a), B = new Set(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

export function containment(small: Iterable<string>, big: Iterable<string>): number {
  const S = new Set(small), B = new Set(big);
  if (S.size === 0) return 0;
  let inter = 0;
  for (const x of S) if (B.has(x)) inter++;
  return inter / S.size;
}

export function stripMarkdown(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/[*_`>]+/g, "")
    .replace(/\|/g, " ")
    .replace(/[ \t]+/g, " ");
}

const BOILERPLATE = /(cookie|subscribe|sign up|sign in|log in|newsletter|all rights reserved|click here|privacy policy|terms of (use|service)|advertisement|skip to (main )?content|follow us|share this|read more|related articles?)/i;

export function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const block of stripMarkdown(text).split(/\n{1,}/)) {
    const b = block.trim();
    if (!b) continue;
    for (const s of b.split(/(?<=[.!?])\s+(?=[A-Z0-9“"'(\[])/)) {
      const t = s.trim();
      if (t.length >= 30 && t.length <= 600 && !BOILERPLATE.test(t) && !t.endsWith("?")) out.push(t);
    }
  }
  return out;
}

export interface ParsedNumber { raw: string; value: number; unit: string }
const MULT: Record<string, number> = { thousand: 1e3, k: 1e3, million: 1e6, m: 1e6, billion: 1e9, bn: 1e9, b: 1e9, trillion: 1e12 };

export function extractNumbers(text: string): ParsedNumber[] {
  const out: ParsedNumber[] = [];
  const re = /(\$|€|£)?\b(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s?(%)|\s?(percent|per cent|thousand|million|billion|trillion|bn|k|m|b)\b)?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const intPart = (m[2] ?? "").replace(/,/g, "");
    let value = Number(intPart + (m[3] ? "." + m[3] : ""));
    if (!Number.isFinite(value)) continue;
    const suffix = (m[4] ?? m[5] ?? "").toLowerCase();
    let unit = m[1] ? "currency" : "";
    if (suffix === "%" || suffix === "percent" || suffix === "per cent") unit = "percent";
    else if (suffix && MULT[suffix]) value *= MULT[suffix]!;
    const isYear = !unit && !m[3] && value >= 1900 && value <= 2100 && !suffix;
    out.push({ raw: m[0].trim(), value, unit: isYear ? "year" : unit });
  }
  return out;
}

export function hasHedge(s: string): boolean {
  return /\b(may|might|could|possibly|reportedly|allegedly|appears?|seems?|suggests?|likely|unclear|rumou?r(ed)?|claims?)\b/i.test(s);
}
export function isAttributed(s: string): boolean {
  return /\b(according to|said|says|stated|reported by|told|announced|claimed|per)\b/i.test(s);
}
export function isNegated(s: string): boolean {
  return words(s).some(w => NEGATORS.has(w));
}
