import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { readZip, writeZip } from "../../validation/zip.mjs";
import { NexusError, notFound, validationError } from "../core/errors.js";
import { nowIso, sha256 } from "../core/util.js";
import type { JobStore, DeliverableRecord } from "../jobs/store.js";
import type { NexusConfig } from "../core/config.js";
import { renderReportMarkdown } from "../reports/render.js";
import type { ResearchReport } from "../reports/types.js";
import { markdownToDocx, markdownToHtml } from "./markdown.js";

export const KINDS = ["research_report", "document", "technical_spec", "project_plan", "dataset", "project_files"] as const;
export const FORMATS = ["md", "html", "docx", "csv", "json", "jsonl", "zip"] as const;
export type Kind = (typeof KINDS)[number];
export type Format = (typeof FORMATS)[number];

const section = z.object({ heading: z.string().min(1).max(200), body: z.string().max(100_000), level: z.number().int().min(2).max(4).default(2) });
const planSchema = z.object({
  summary: z.string().max(5000).default(""),
  milestones: z.array(z.object({
    name: z.string().min(1).max(200), due: z.string().max(40).optional(),
    tasks: z.array(z.object({ title: z.string().min(1).max(300), owner: z.string().max(100).optional(), status: z.string().max(40).default("todo"), estimate: z.string().max(40).optional() })).max(100),
  })).min(1).max(40),
  risks: z.array(z.object({ risk: z.string().max(500), mitigation: z.string().max(500).default("") })).max(40).default([]),
});
const specSchema = z.object({
  overview: z.string().max(10_000), goals: z.array(z.string().max(500)).default([]), nonGoals: z.array(z.string().max(500)).default([]),
  requirements: z.array(z.object({ id: z.string().max(30), text: z.string().max(1000), priority: z.enum(["must", "should", "could"]).default("should") })).default([]),
  architecture: z.string().max(20_000).default(""), dataModel: z.string().max(20_000).default(""), api: z.string().max(20_000).default(""),
  risks: z.array(z.string().max(500)).default([]), openQuestions: z.array(z.string().max(500)).default([]), acceptanceCriteria: z.array(z.string().max(500)).default([]),
});

export const deliverableInputSchema = z.object({
  kind: z.enum(KINDS),
  format: z.enum(FORMATS),
  title: z.string().min(1).max(200),
  jobId: z.string().uuid().optional(),
  taskId: z.string().uuid().optional(),
  sections: z.array(section).max(80).optional(),
  plan: planSchema.optional(),
  spec: specSchema.optional(),
  columns: z.array(z.string().min(1).max(100)).max(100).optional(),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))).max(100_000).optional(),
  files: z.array(z.object({ path: z.string().min(1).max(300), content: z.string().max(5_000_000) })).max(300).optional(),
  returnInline: z.boolean().default(false),
});
export type DeliverableInput = z.infer<typeof deliverableInputSchema>;

const ALLOWED: Record<Kind, Format[]> = {
  research_report: ["md", "html", "docx", "json"],
  document: ["md", "html", "docx"],
  technical_spec: ["md", "html", "docx"],
  project_plan: ["md", "html", "docx", "csv", "json"],
  dataset: ["csv", "json", "jsonl"],
  project_files: ["zip"],
};

export function slug(s: string): string {
  const out = s.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return out || "untitled";
}

/** CSV with formula-injection protection (leading = + - @ are neutralised). */
export function toCsv(columns: string[], rows: Array<Record<string, string | number | boolean | null>>): string {
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map(cell).join(","), ...rows.map(r => columns.map(c => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}

export function validateProjectPath(p: string): string {
  if (p.includes("\0") || p.includes("\\") || p.startsWith("/") || /^[A-Za-z]:/.test(p)) throw validationError(`Unsafe file path: ${JSON.stringify(p)}`, "Use relative POSIX paths such as src/index.ts.");
  const norm = path.posix.normalize(p);
  if (norm.startsWith("..") || norm.split("/").includes("..") || norm === ".") throw validationError(`Path escapes the project root: ${JSON.stringify(p)}`);
  return norm;
}

function sectionsToMd(title: string, sections: Array<{ heading: string; body: string; level: number }>, intro?: string): string {
  return [`# ${title}`, "", ...(intro ? [intro, ""] : []), ...sections.flatMap(s => [`${"#".repeat(s.level)} ${s.heading}`, "", s.body, ""])].join("\n");
}

function planToMd(title: string, p: z.infer<typeof planSchema>): string {
  const L = [`# ${title}`, ""];
  if (p.summary) L.push(p.summary, "");
  for (const m of p.milestones) {
    L.push(`## ${m.name}${m.due ? ` (due ${m.due})` : ""}`, "");
    if (m.tasks.length) { L.push("| Task | Owner | Status | Estimate |", "|---|---|---|---|"); for (const t of m.tasks) L.push(`| ${t.title.replace(/\|/g, "\\|")} | ${t.owner ?? ""} | ${t.status} | ${t.estimate ?? ""} |`); L.push(""); }
  }
  if (p.risks.length) { L.push("## Risks", "", "| Risk | Mitigation |", "|---|---|", ...p.risks.map(r => `| ${r.risk.replace(/\|/g, "\\|")} | ${r.mitigation.replace(/\|/g, "\\|")} |`), ""); }
  return L.join("\n");
}

function specToMd(title: string, s: z.infer<typeof specSchema>): string {
  const L = [`# ${title}`, "", "## Overview", "", s.overview, ""];
  const list = (h: string, xs: string[]) => { if (xs.length) L.push(`## ${h}`, "", ...xs.map(x => `- ${x}`), ""); };
  list("Goals", s.goals); list("Non-goals", s.nonGoals);
  if (s.requirements.length) L.push("## Requirements", "", "| ID | Priority | Requirement |", "|---|---|---|", ...s.requirements.map(r => `| ${r.id} | ${r.priority} | ${r.text.replace(/\|/g, "\\|")} |`), "");
  for (const [h, v] of [["Architecture", s.architecture], ["Data model", s.dataModel], ["API", s.api]] as const) if (v) L.push(`## ${h}`, "", v, "");
  list("Risks", s.risks); list("Open questions", s.openQuestions); list("Acceptance criteria", s.acceptanceCriteria);
  return L.join("\n");
}

export interface DeliverableResult { record: DeliverableRecord; verified: true; inline?: { encoding: "utf8" | "base64"; content: string; truncated: boolean } }

/**
 * Create a file on disk and verify it. Success is only reported after the bytes are re-read from disk and checked;
 * nothing is "generated" unless it exists.
 */
export async function createDeliverable(cfg: Pick<NexusConfig, "outputDir" | "maxDeliverableBytes">, store: JobStore, raw: unknown): Promise<DeliverableResult> {
  const parsed = deliverableInputSchema.safeParse(raw);
  if (!parsed.success) throw validationError("Invalid deliverable request: " + parsed.error.issues.map(i => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  const input = parsed.data;
  if (!ALLOWED[input.kind].includes(input.format)) throw validationError(`Format "${input.format}" is not available for kind "${input.kind}". Allowed: ${ALLOWED[input.kind].join(", ")}.`);

  let md = "";
  let data: Buffer;
  const needMd = ["md", "html", "docx"].includes(input.format);

  switch (input.kind) {
    case "research_report": {
      if (!input.jobId) throw validationError("research_report requires jobId.");
      const stored = store.getReport(input.jobId);
      if (!stored) throw notFound(`Job ${input.jobId} has no report yet.`, "Check nexus_get_job; a report exists once the job has produced evidence.");
      if ((stored.report as { schemaVersion?: number }).schemaVersion !== 3) throw validationError("This job was created by Nexus v2; export is only supported for v3 reports.");
      const rep = stored.report as ResearchReport;
      if (input.format === "json") { md = ""; data = Buffer.from(JSON.stringify({ report: rep, synthesis: stored.synthesis ?? null }, null, 2)); break; }
      md = renderReportMarkdown(rep, stored.synthesis);
      data = Buffer.alloc(0); break;
    }
    case "document": case "technical_spec": case "project_plan": case "dataset": case "project_files": data = Buffer.alloc(0); break;
  }

  if (input.kind === "document") {
    if (!input.sections?.length) throw validationError("document requires at least one section ({heading, body}).");
    md = sectionsToMd(input.title, input.sections);
  } else if (input.kind === "technical_spec") {
    if (input.spec) md = specToMd(input.title, input.spec);
    else if (input.sections?.length) md = sectionsToMd(input.title, input.sections);
    else throw validationError("technical_spec requires `spec` or `sections`.");
  } else if (input.kind === "project_plan") {
    if (!input.plan) throw validationError("project_plan requires `plan`.");
    if (input.format === "json") data = Buffer.from(JSON.stringify(input.plan, null, 2));
    else if (input.format === "csv") {
      const rows = input.plan.milestones.flatMap(m => m.tasks.map(t => ({ milestone: m.name, due: m.due ?? "", task: t.title, owner: t.owner ?? "", status: t.status, estimate: t.estimate ?? "" })));
      if (!rows.length) throw validationError("The plan has no tasks to export as CSV.");
      data = Buffer.from(toCsv(["milestone", "due", "task", "owner", "status", "estimate"], rows));
    } else md = planToMd(input.title, input.plan);
  } else if (input.kind === "dataset") {
    if (!input.rows?.length) throw validationError("dataset requires a non-empty `rows` array.");
    const columns = input.columns ?? [...new Set(input.rows.flatMap(r => Object.keys(r)))];
    if (input.format === "csv") data = Buffer.from(toCsv(columns, input.rows));
    else if (input.format === "json") data = Buffer.from(JSON.stringify(input.rows, null, 2));
    else data = Buffer.from(input.rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  } else if (input.kind === "project_files") {
    if (!input.files?.length) throw validationError("project_files requires a non-empty `files` array.");
    const seen = new Set<string>();
    const entries = input.files.map(f => {
      const p = validateProjectPath(f.path);
      if (seen.has(p)) throw validationError(`Duplicate path: ${p}`);
      seen.add(p);
      return { name: p, data: Buffer.from(f.content, "utf8") };
    });
    data = writeZip(entries, { date: new Date() });
  }

  if (needMd) {
    if (input.format === "md") data = Buffer.from(md.endsWith("\n") ? md : md + "\n");
    else if (input.format === "html") data = Buffer.from(markdownToHtml(md, input.title));
    else if (input.format === "docx") data = await markdownToDocx(md, input.title);
  }
  if (data.length === 0) throw new NexusError("Generated content was empty; nothing was written.", { kind: "internal" });
  if (data.length > cfg.maxDeliverableBytes) throw validationError(`Deliverable would be ${data.length} bytes, over the ${cfg.maxDeliverableBytes}-byte limit (NEXUS_MAX_DELIVERABLE_BYTES).`);

  const id = randomUUID();
  const dir = path.join(cfg.outputDir, new Date().toISOString().slice(0, 7));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${slug(input.title)}-${id.slice(0, 8)}.${input.format}`);
  if (path.relative(cfg.outputDir, file).startsWith("..")) throw new NexusError("Refusing to write outside the output directory.", { kind: "internal" });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);

  // Verify from disk.
  const back = fs.readFileSync(file);
  const digest = sha256(back);
  if (back.length !== data.length || digest !== sha256(data)) throw new NexusError("Verification failed: file on disk does not match generated content.", { kind: "internal" });
  if (input.format === "docx" || input.format === "zip") {
    const z = readZip(back);
    if (input.format === "docx" && !z.entries.some(e => e.name === "word/document.xml")) throw new NexusError("Verification failed: generated .docx has no word/document.xml.", { kind: "internal" });
    for (const e of z.entries) z.read(e);
  }
  if (input.format === "json") JSON.parse(back.toString("utf8"));

  const record: DeliverableRecord = { id, jobId: input.jobId ?? null, taskId: input.taskId ?? null, kind: input.kind, format: input.format, title: input.title, path: file, bytes: back.length, sha256: digest, createdAt: nowIso() };
  store.addDeliverable(record);
  const out: DeliverableResult = { record, verified: true };
  if (input.returnInline) {
    const text = ["md", "html", "csv", "json", "jsonl"].includes(input.format);
    const limit = text ? 60_000 : 200_000;
    const slice = back.subarray(0, limit);
    out.inline = { encoding: text ? "utf8" : "base64", content: text ? slice.toString("utf8") : slice.toString("base64"), truncated: back.length > limit };
  }
  return out;
}
