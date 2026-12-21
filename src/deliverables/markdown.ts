import { AlignmentType, Document, HeadingLevel, LevelFormat, Packer, Paragraph, ShadingType, Table, TableCell, TableRow, TextRun, WidthType } from "docx";

/** Tiny, safe Markdown subset: headings, paragraphs, bullet/numbered lists, tables, fenced code, bold/italic/code/links. */
export type Block =
  | { t: "h"; level: number; text: string }
  | { t: "p"; text: string }
  | { t: "ul"; items: string[] }
  | { t: "ol"; items: string[] }
  | { t: "code"; text: string }
  | { t: "table"; head: string[]; rows: string[][] }
  | { t: "hr" };

export function parseMarkdown(md: string): Block[] {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    const fence = line.match(/^```/);
    if (fence) {
      const buf: string[] = []; i++;
      while (i < lines.length && !/^```/.test(lines[i]!)) buf.push(lines[i++]!);
      i++; out.push({ t: "code", text: buf.join("\n") }); continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { out.push({ t: "h", level: h[1]!.length, text: h[2]!.trim() }); i++; continue; }
    if (/^\s*(---|\*\*\*)\s*$/.test(line)) { out.push({ t: "hr" }); i++; continue; }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]!)) {
      const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim());
      const head = cells(line); i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!)) rows.push(cells(lines[i++]!));
      out.push({ t: "table", head, rows }); continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) items.push(lines[i++]!.replace(/^\s*[-*+]\s+/, ""));
      out.push({ t: "ul", items }); continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) items.push(lines[i++]!.replace(/^\s*\d+[.)]\s+/, ""));
      out.push({ t: "ol", items }); continue;
    }
    const buf: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,6}\s|```|\s*[-*+]\s+|\s*\d+[.)]\s+|\s*\|)/.test(lines[i]!)) buf.push(lines[i++]!.trim());
    if (!buf.length) { buf.push(line.trim()); i++; }
    out.push({ t: "p", text: buf.join(" ") });
  }
  return out;
}

export const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const safeHref = (u: string) => (/^(https?:\/\/|mailto:)/i.test(u.trim()) ? u.trim() : "#");

interface Span { text: string; bold?: boolean; italic?: boolean; code?: boolean; href?: string }
export function parseInline(src: string): Span[] {
  const spans: Span[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\)|\*[^*\s][^*]*\*)/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) spans.push({ text: src.slice(last, m.index) });
    const tok = m[0];
    if (tok.startsWith("**")) spans.push({ text: tok.slice(2, -2), bold: true });
    else if (tok.startsWith("`")) spans.push({ text: tok.slice(1, -1), code: true });
    else if (tok.startsWith("[")) { const mm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/)!; spans.push({ text: mm[1]!, href: safeHref(mm[2]!) }); }
    else spans.push({ text: tok.slice(1, -1), italic: true });
    last = m.index + tok.length;
  }
  if (last < src.length) spans.push({ text: src.slice(last) });
  return spans;
}

const inlineHtml = (s: string) => parseInline(s).map(sp => {
  const t = escapeHtml(sp.text);
  if (sp.href) return `<a href="${escapeHtml(sp.href)}" rel="noopener noreferrer">${t}</a>`;
  if (sp.code) return `<code>${t}</code>`;
  if (sp.bold) return `<strong>${t}</strong>`;
  if (sp.italic) return `<em>${t}</em>`;
  return t;
}).join("");

export function markdownToHtml(md: string, title: string): string {
  const body = parseMarkdown(md).map(b => {
    switch (b.t) {
      case "h": return `<h${Math.min(6, b.level)}>${inlineHtml(b.text)}</h${Math.min(6, b.level)}>`;
      case "p": return `<p>${inlineHtml(b.text)}</p>`;
      case "ul": return `<ul>${b.items.map(i => `<li>${inlineHtml(i)}</li>`).join("")}</ul>`;
      case "ol": return `<ol>${b.items.map(i => `<li>${inlineHtml(i)}</li>`).join("")}</ol>`;
      case "code": return `<pre><code>${escapeHtml(b.text)}</code></pre>`;
      case "hr": return "<hr>";
      case "table": return `<div class="tw"><table><thead><tr>${b.head.map(c => `<th>${inlineHtml(c)}</th>`).join("")}</tr></thead><tbody>${b.rows.map(r => `<tr>${r.map(c => `<td>${inlineHtml(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    }
  }).join("\n");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<style>:root{color-scheme:light dark}body{font:16px/1.6 system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem}h1,h2,h3{line-height:1.25}code,pre{font-family:ui-monospace,monospace;background:rgba(127,127,127,.15);border-radius:4px}code{padding:.1em .3em}pre{padding:.75rem;overflow:auto}.tw{overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{border:1px solid rgba(127,127,127,.4);padding:.4rem .6rem;text-align:left;vertical-align:top}th{background:rgba(127,127,127,.15)}a{word-break:break-all}</style>
</head><body>\n${body}\n</body></html>\n`;
}

function runs(src: string): TextRun[] {
  return parseInline(src).map(sp => new TextRun({ text: sp.text, bold: sp.bold ?? false, italics: sp.italic ?? false, ...(sp.code ? { font: "Consolas" } : {}), ...(sp.href ? { text: `${sp.text} (${sp.href})` } : {}) }));
}
const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];

export async function markdownToDocx(md: string, title: string): Promise<Buffer> {
  const children: Array<Paragraph | Table> = [];
  for (const b of parseMarkdown(md)) {
    if (b.t === "h") children.push(new Paragraph({ heading: HEADINGS[Math.min(5, b.level - 1)]!, children: runs(b.text) }));
    else if (b.t === "p") children.push(new Paragraph({ spacing: { after: 120 }, children: runs(b.text) }));
    else if (b.t === "ul") for (const it of b.items) children.push(new Paragraph({ numbering: { reference: "bul", level: 0 }, children: runs(it) }));
    else if (b.t === "ol") for (const it of b.items) children.push(new Paragraph({ numbering: { reference: "num", level: 0 }, children: runs(it) }));
    else if (b.t === "code") for (const l of b.text.split("\n")) children.push(new Paragraph({ shading: { type: ShadingType.CLEAR, fill: "EEEEEE" }, children: [new TextRun({ text: l || " ", font: "Consolas", size: 18 })] }));
    else if (b.t === "hr") children.push(new Paragraph({ border: { bottom: { style: "single", size: 6, color: "999999", space: 1 } }, children: [] }));
    else if (b.t === "table") {
      const cols = Math.max(b.head.length, ...b.rows.map(r => r.length), 1);
      const cell = (txt: string, head: boolean) => new TableCell({ width: { size: Math.floor(9000 / cols), type: WidthType.DXA }, ...(head ? { shading: { type: ShadingType.CLEAR, fill: "E7E6E6" } } : {}), children: [new Paragraph({ children: parseInline(txt).map(sp => new TextRun({ text: sp.text, bold: head || (sp.bold ?? false) })) })] });
      const pad = (r: string[]) => Array.from({ length: cols }, (_, i) => r[i] ?? "");
      children.push(new Table({ width: { size: 9000, type: WidthType.DXA }, rows: [new TableRow({ tableHeader: true, children: pad(b.head).map(c => cell(c, true)) }), ...b.rows.map(r => new TableRow({ children: pad(r).map(c => cell(c, false)) }))] }));
      children.push(new Paragraph({ children: [] }));
    }
  }
  const doc = new Document({
    title, creator: "Nexus", description: "Generated by Nexus",
    numbering: { config: ["bul", "num"].map(ref => ({ reference: ref, levels: [{ level: 0, format: ref === "bul" ? LevelFormat.BULLET : LevelFormat.DECIMAL, text: ref === "bul" ? "•" : "%1.", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 720, hanging: 360 } } } }] })) },
    sections: [{ children }],
  });
  return Buffer.from(await Packer.toBuffer(doc));
}
