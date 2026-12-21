import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createDeliverable, toCsv, validateProjectPath, slug } from "../src/deliverables/generate.js";
import { markdownToHtml, parseMarkdown } from "../src/deliverables/markdown.js";
import { JobStore } from "../src/jobs/store.js";
import { readZip } from "../validation/zip.mjs";
import { testConfig, tmpDir } from "./helpers.js";

function setup(env: Record<string, string> = {}) {
  const cfg = testConfig(env);
  fs.mkdirSync(cfg.outputDir, { recursive: true });
  return { cfg, store: new JobStore(cfg.dbPath) };
}

describe("deliverables are real, verified files", () => {
  it("document → md / html / docx", async () => {
    const { cfg, store } = setup();
    const sections = [{ heading: "Overview", body: "Some **bold** text and a [link](https://example.com).\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |", level: 2 }];
    for (const format of ["md", "html", "docx"] as const) {
      const r = await createDeliverable(cfg, store, { kind: "document", format, title: "My Doc", sections });
      expect(r.verified).toBe(true);
      expect(fs.existsSync(r.record.path)).toBe(true);
      expect(fs.statSync(r.record.path).size).toBe(r.record.bytes);
      expect(path.relative(cfg.outputDir, r.record.path).startsWith("..")).toBe(false);
      if (format === "docx") {
        const z = readZip(fs.readFileSync(r.record.path));
        const xml = z.read("word/document.xml").toString();
        expect(xml).toContain("Overview"); expect(xml).toContain("bold"); expect(xml).toContain("<w:tbl>");
      }
      expect(store.getDeliverable(r.record.id)!.sha256).toBe(r.record.sha256);
    }
  });
  it("dataset → csv (formula-injection safe) / json / jsonl", async () => {
    const { cfg, store } = setup();
    const rows = [{ name: "=HYPERLINK(\"http://evil\")", note: "a,b \"q\"", n: 5 }, { name: "ok", note: "-5", n: 1.5 }];
    const csv = await createDeliverable(cfg, store, { kind: "dataset", format: "csv", title: "data", rows });
    const text = fs.readFileSync(csv.record.path, "utf8");
    expect(text).toContain("'=HYPERLINK"); expect(text).toContain('"a,b ""q"""'); expect(text.split("\r\n")[0]).toBe("name,note,n"); expect(text).toContain(",-5,");
    const js = await createDeliverable(cfg, store, { kind: "dataset", format: "json", title: "data", rows });
    expect(JSON.parse(fs.readFileSync(js.record.path, "utf8"))).toHaveLength(2);
    const jl = await createDeliverable(cfg, store, { kind: "dataset", format: "jsonl", title: "data", rows });
    expect(fs.readFileSync(jl.record.path, "utf8").trim().split("\n")).toHaveLength(2);
    expect(toCsv(["a"], [{ a: "+1+1" }])).toContain("'+1+1");
  });
  it("project_plan and technical_spec render structured content", async () => {
    const { cfg, store } = setup();
    const plan = { summary: "Ship v1", milestones: [{ name: "M1", due: "2027-01-31", tasks: [{ title: "Build | pipe", owner: "ana", status: "todo" }] }], risks: [{ risk: "Slip", mitigation: "Cut scope" }] };
    const md = await createDeliverable(cfg, store, { kind: "project_plan", format: "md", title: "Plan", plan });
    const t = fs.readFileSync(md.record.path, "utf8");
    expect(t).toContain("## M1 (due 2027-01-31)"); expect(t).toContain("Build \\| pipe"); expect(t).toContain("## Risks");
    const csv = await createDeliverable(cfg, store, { kind: "project_plan", format: "csv", title: "Plan", plan });
    expect(fs.readFileSync(csv.record.path, "utf8")).toContain("M1,2027-01-31");
    const spec = await createDeliverable(cfg, store, { kind: "technical_spec", format: "docx", title: "Spec", spec: { overview: "Does a thing", goals: ["g1"], nonGoals: [], requirements: [{ id: "R1", text: "Must work", priority: "must" }], architecture: "A -> B", dataModel: "", api: "", risks: [], openQuestions: ["q?"], acceptanceCriteria: ["done"] } });
    expect(readZip(fs.readFileSync(spec.record.path)).read("word/document.xml").toString()).toContain("Must work");
  });
  it("project_files → a valid zip with exactly the supplied files; hostile paths are rejected", async () => {
    const { cfg, store } = setup();
    const r = await createDeliverable(cfg, store, { kind: "project_files", format: "zip", title: "scaffold", files: [{ path: "src/index.ts", content: "export {}\n" }, { path: "README.md", content: "# hi" }] });
    const z = readZip(fs.readFileSync(r.record.path));
    expect(z.entries.map(e => e.name).sort()).toEqual(["README.md", "src/index.ts"]);
    expect(z.read("src/index.ts").toString()).toBe("export {}\n");
    for (const bad of ["../evil.sh", "/etc/passwd", "a/../../b", "C:\\x", "a\\b", "x\0y"]) {
      await expect(createDeliverable(cfg, store, { kind: "project_files", format: "zip", title: "x", files: [{ path: bad, content: "x" }] }), bad).rejects.toThrow(/Unsafe|escapes/);
    }
    await expect(createDeliverable(cfg, store, { kind: "project_files", format: "zip", title: "x", files: [{ path: "a.txt", content: "1" }, { path: "./a.txt", content: "2" }] })).rejects.toThrow(/Duplicate/);
    expect(validateProjectPath("a/./b.txt")).toBe("a/b.txt");
  });
  it("HTML output escapes content and only allows http(s)/mailto links", () => {
    const html = markdownToHtml("# <script>alert(1)</script>\n\n[x](javascript:alert(1)) and [ok](https://e.com) <img src=x onerror=1>", "T <b>");
    expect(html).not.toMatch(/<script>alert/); expect(html).not.toContain("javascript:"); expect(html).toContain('href="#"'); expect(html).toContain('href="https://e.com"');
    expect(html).toContain("&lt;img"); expect(html).toContain("Content-Security-Policy"); expect(html).toContain("<title>T &lt;b&gt;</title>");
  });
  it("research_report requires a real job report; unsupported kind/format combos fail clearly", async () => {
    const { cfg, store } = setup();
    await expect(createDeliverable(cfg, store, { kind: "research_report", format: "md", title: "r" })).rejects.toThrow(/requires jobId/);
    await expect(createDeliverable(cfg, store, { kind: "research_report", format: "md", title: "r", jobId: "00000000-0000-4000-8000-000000000000" })).rejects.toThrow(/no report/);
    await expect(createDeliverable(cfg, store, { kind: "dataset", format: "docx", title: "r", rows: [{ a: 1 }] })).rejects.toThrow(/not available/);
    await expect(createDeliverable(cfg, store, { kind: "document", format: "md", title: "r" })).rejects.toThrow(/at least one section/);
    await expect(createDeliverable(cfg, store, { kind: "bogus", format: "md", title: "r" })).rejects.toThrow(/Invalid deliverable/);
    expect(store.listDeliverables()).toHaveLength(0);                      // nothing recorded for failures
  });
  it("enforces the size limit and leaves no files behind on failure", async () => {
    const { cfg, store } = setup({ NEXUS_MAX_DELIVERABLE_BYTES: "1000" });
    await expect(createDeliverable(cfg, store, { kind: "document", format: "md", title: "big", sections: [{ heading: "h", body: "x".repeat(5000), level: 2 }] })).rejects.toThrow(/over the 1000-byte limit/);
    const files = fs.existsSync(cfg.outputDir) ? fs.readdirSync(cfg.outputDir, { recursive: true }) : [];
    expect(files.filter(f => String(f).endsWith(".md") || String(f).endsWith(".tmp"))).toHaveLength(0);
  });
  it("return_inline gives text for text formats and base64 for binary", async () => {
    const { cfg, store } = setup();
    const t = await createDeliverable(cfg, store, { kind: "document", format: "md", title: "inline", sections: [{ heading: "H", body: "body text", level: 2 }], returnInline: true });
    expect(t.inline).toMatchObject({ encoding: "utf8", truncated: false }); expect(t.inline!.content).toContain("body text");
    const d = await createDeliverable(cfg, store, { kind: "document", format: "docx", title: "inline", sections: [{ heading: "H", body: "b", level: 2 }], returnInline: true });
    expect(d.inline!.encoding).toBe("base64"); expect(Buffer.from(d.inline!.content, "base64").subarray(0, 2).toString()).toBe("PK");
  });
  it("utility behaviour", () => {
    expect(slug("Héllo, Wörld! 2026")).toBe("hello-world-2026"); expect(slug("???")).toBe("untitled");
    expect(parseMarkdown("# H\n\ntext\n\n1. a\n2. b")).toHaveLength(3);
  });
});
void tmpDir;
