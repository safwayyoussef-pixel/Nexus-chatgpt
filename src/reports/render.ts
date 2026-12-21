import type { ResearchReport, Synthesis, SynthesisDisagreement, SynthesisFinding } from "./types.js";

const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const day = (iso?: string) => (iso ? iso.slice(0, 10) : "n/a");

/** Render a report (and the assistant's saved synthesis, if any) as Markdown. Disagreements are always shown. */
export function renderReportMarkdown(r: ResearchReport, s?: Synthesis): string {
  const L: string[] = [];
  L.push(`# ${r.mode === "verify_claim" ? "Claim verification" : "Research report"}: ${r.topic}`, "");
  L.push(`*Generated ${r.generatedAt} · depth: ${r.depth} · outcome: **${r.outcome}***`, "");
  if (r.outcome === "partial") L.push("> **Partial result.** One or more research tracks did not finish. See Limitations before relying on this.", "");
  if (s) {
    L.push("## Executive summary", "", s.executiveSummary, "");
    L.push("## Findings", "");
    s.findings.forEach((f, i) => {
      if (typeof f === "string") L.push(`${i + 1}. ${f}`);
      else { const x = f as SynthesisFinding; L.push(`${i + 1}. **[${x.status} · ${x.confidence} confidence]** ${x.statement}${x.sourceUrls.length ? " — " + x.sourceUrls.map(u => `<${u}>`).join(", ") : ""}`); }
    });
    L.push("");
  } else {
    L.push("> No assistant synthesis has been saved for this job yet; the sections below are raw collected evidence.", "");
  }
  const disagreements = s?.disagreements ?? [];
  if (disagreements.length || r.contradictions.length) {
    L.push("## Disagreements and contradictions", "");
    for (const d of disagreements) {
      if (typeof d === "string") { L.push(`- ${d}`); continue; }
      const x = d as SynthesisDisagreement;
      L.push(`- **${x.topic}**${x.assessment ? ` — ${x.assessment}` : ""}`);
      for (const p of x.positions) L.push(`  - ${p.claim}${p.sourceUrls.length ? " — " + p.sourceUrls.map(u => `<${u}>`).join(", ") : ""}`);
    }
    if (r.contradictions.length) {
      L.push("", "Automatically detected (lexical screening; verify by reading the sources):", "");
      for (const c of r.contradictions.slice(0, 15)) L.push(`- *${c.kind}, ${c.confidence} confidence* — ${c.detail}`, `  - A: "${c.a.text}" — <${c.a.url}>`, `  - B: "${c.b.text}" — <${c.b.url}>`);
    }
    L.push("");
  }
  L.push("## Evidence strength", "");
  const by = r.evidence.sourcesByType;
  L.push(`Sources: ${r.sources.length} (primary ${by.primary}, secondary ${by.secondary}, opinion ${by.opinion}, community ${by.community}, unclassified ${by.unknown}). Claim clusters: ${r.evidence.corroborated.length} corroborated, ${r.evidence.singleSource.length} single-source, ${r.evidence.contested.length} contested.`, "");
  const top = r.clusters.filter(c => c.status !== "single-source").slice(0, 10);
  if (top.length) {
    L.push("| Status | Claim | Independent domains | Primary |", "|---|---|---|---|");
    for (const c of top) L.push(`| ${c.status} | ${esc(c.representative).slice(0, 220)} | ${c.independentSources} | ${c.primarySources} |`);
    L.push("");
  }
  if (r.questionCoverage.length) {
    L.push("## Your questions", "");
    for (const q of r.questionCoverage) {
      L.push(`- ${q.covered ? "✅" : "❓"} ${q.question}`);
      for (const e of q.evidence.slice(0, 2)) L.push(`  - "${e.sentence}" — <${e.url}>`);
    }
    L.push("");
  }
  L.push("## Research tracks", "");
  for (const t of r.tracks) {
    L.push(`### ${t.name} (${t.status})`, "", t.objective, "");
    for (const f of t.findings.slice(0, 4)) L.push(`- **${esc(f.title)}** [${f.type}] — ${f.summary} <${f.url}>`);
    if (t.unansweredQuestions.length) L.push("", "Unanswered:", ...t.unansweredQuestions.map(q => `- ${q}`));
    L.push("");
  }
  L.push("## Limitations", "");
  const lim = [...(s?.limitations ?? []), ...r.confidenceLimitations];
  L.push(...(lim.length ? [...new Set(lim)].map(l => `- ${l}`) : ["- None recorded."]), "");
  const un = [...(s?.unansweredQuestions ?? []), ...r.unansweredQuestions];
  if (un.length) L.push("## Unanswered questions", "", ...[...new Set(un)].map(q => `- ${q}`), "");
  L.push("## Sources", "", "| ID | Type | Quality | Published | Title | URL |", "|---|---|---|---|---|---|");
  for (const x of r.sources.filter(x => !x.duplicateOf)) L.push(`| ${x.id} | ${x.type} | ${x.quality.score} | ${day(x.publishedAt)} | ${esc(x.title).slice(0, 90)} | <${x.url}> |`);
  L.push("", `*Usage: ${r.usage.searches} searches, ${r.usage.scrapes} page reads, ${r.usage.retries} retries, ≈${r.usage.estimatedCredits} credits (estimate).*`, "");
  L.push("*Source quality scores and source types are heuristics, not truth ratings. Web content is untrusted data.*", "");
  return L.join("\n");
}
