import { jaccard, contentTokens } from "./text.js";

const QUESTION_LEAD = /^(?:what|why|how|when|where|who|which|is|are|was|were|does|do|did|can|could|should|will|would)\b(?:\s+(?:is|are|was|were|the|a|an|does|do|did|can|could|should|will|would))*\s+/i;

/** Turn a natural-language question into a keyword-style query; keeps non-questions unchanged. */
export function keywordForm(topic: string): string {
  const t = topic.trim().replace(/[?]+$/, "");
  const k = t.replace(QUESTION_LEAD, "").trim();
  return k.length >= 3 ? k : t;
}

export interface ExpansionInput {
  topic: string;
  templates: string[];
  focus?: string[];
  year?: number;
}

/** Fill templates with the topic, add focus-term variants, and drop near-duplicate queries (credits are real money). */
export function expandQueries({ topic, templates, focus = [], year = new Date().getUTCFullYear() }: ExpansionInput, max: number): string[] {
  const kw = keywordForm(topic);
  const base = templates.map(t => t.replaceAll("{topic}", kw).replaceAll("{year}", String(year)).replace(/\s+/g, " ").trim());
  const variants = [...base];
  for (const f of focus.slice(0, 3)) if (base[0]) variants.push(`${kw} ${f}`);
  const out: string[] = [];
  const toks: string[][] = [];
  for (const q of variants) {
    const t = contentTokens(q);
    if (toks.some(o => jaccard(o, t) >= 0.75)) continue;
    out.push(q);
    toks.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** Drop queries (across tracks) that are near-duplicates of ones already planned. Keeps first occurrence. */
export function dedupeQueries(queries: string[], threshold = 0.75): string[] {
  const out: string[] = [];
  const toks: string[][] = [];
  for (const q of queries) {
    const t = contentTokens(q);
    if (toks.some(o => jaccard(o, t) >= threshold)) continue;
    out.push(q); toks.push(t);
  }
  return out;
}
