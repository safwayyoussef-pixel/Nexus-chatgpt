import { randomUUID } from "node:crypto";
import { z } from "zod";
import { notFound, validationError } from "../core/errors.js";
import { nowIso } from "../core/util.js";
import type { JobManager } from "../jobs/manager.js";
import type { JobStore, TaskRecord, TaskStep } from "../jobs/store.js";

export const stepInput = z.object({
  title: z.string().min(2).max(300),
  kind: z.enum(["research", "verify", "write", "code", "review", "other"]).default("other"),
  researchTopic: z.string().min(3).max(1000).optional(),
  dependsOn: z.array(z.string()).max(10).optional(),
  notes: z.string().max(2000).optional(),
});
export const createTaskInput = z.object({
  title: z.string().min(2).max(200),
  goal: z.string().min(5).max(4000),
  steps: z.array(stepInput).max(30).optional(),
  startResearch: z.boolean().default(true),
});

export function defaultSteps(goal: string): z.infer<typeof stepInput>[] {
  return [
    { title: "Clarify scope, audience and success criteria", kind: "other" },
    { title: `Research: ${goal.slice(0, 120)}`, kind: "research", researchTopic: goal.slice(0, 500) },
    { title: "Verify the key claims that the deliverable will rely on", kind: "verify" },
    { title: "Draft the deliverable", kind: "write", dependsOn: ["step-2", "step-3"] },
    { title: "Review for accuracy, citations and gaps; finalize", kind: "review", dependsOn: ["step-4"] },
  ];
}

export function createTaskPlan(store: JobStore, mgr: JobManager | undefined, raw: unknown): { task: TaskRecord; launched: Array<{ stepId: string; jobId: string; duplicate: string }>; warnings: string[] } {
  const p = createTaskInput.safeParse(raw);
  if (!p.success) throw validationError("Invalid task plan: " + p.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; "));
  const { title, goal, startResearch } = p.data;
  const defs = p.data.steps?.length ? p.data.steps : defaultSteps(goal);
  const id = randomUUID();
  const steps: TaskStep[] = defs.map((d, i) => ({ id: `step-${i + 1}`, title: d.title, kind: d.kind, status: "pending", ...(d.notes ? { notes: d.notes } : {}), ...(d.dependsOn ? { dependsOn: d.dependsOn } : {}) }));
  const ids = new Set(steps.map(s => s.id));
  for (const s of steps) for (const dep of s.dependsOn ?? []) if (!ids.has(dep)) throw validationError(`Step ${s.id} depends on unknown step "${dep}".`);
  const now = nowIso();
  const task: TaskRecord = { id, title, goal, status: "active", steps, createdAt: now, updatedAt: now };
  const launched: Array<{ stepId: string; jobId: string; duplicate: string }> = [];
  const warnings: string[] = [];
  if (startResearch) {
    defs.forEach((d, i) => {
      if (d.kind !== "research" && d.kind !== "verify") return;
      if (!d.researchTopic) return;
      if (!mgr) { warnings.push(`Step ${i + 1}: research could not be launched (job manager unavailable).`); return; }
      try {
        const r = mgr.submit({ topic: d.researchTopic, mode: "research", depth: "standard" }, { parentTaskId: id });
        steps[i]!.jobId = r.job.id; steps[i]!.status = "in_progress";
        launched.push({ stepId: steps[i]!.id, jobId: r.job.id, duplicate: r.duplicate });
      } catch (e) { warnings.push(`Step ${i + 1}: research not launched: ${(e as Error).message}`); }
    });
  }
  store.saveTask(task);
  return { task, launched, warnings };
}

/** Reconcile steps with the state of the jobs they delegated to, then return the task. */
export function getTaskPlan(store: JobStore, id: string): TaskRecord {
  const t = store.getTask(id);
  if (!t) throw notFound(`No task plan with id ${id}.`, "Create one with nexus_create_task_plan.");
  let changed = false;
  for (const s of t.steps) {
    if (!s.jobId || s.status === "done" || s.status === "skipped") continue;
    const j = store.get(s.jobId);
    if (!j) continue;
    if (j.status === "completed") { s.status = "done"; s.notes = `${s.notes ? s.notes + " " : ""}Job ${j.id} completed (${j.outcome}).`.trim(); changed = true; }
    else if ((j.status === "failed" || j.status === "cancelled") && s.status !== "blocked") { s.status = "blocked"; s.notes = `${s.notes ? s.notes + " " : ""}Job ${j.id} ${j.status}: ${j.error ?? ""}`.trim(); changed = true; }
  }
  if (changed) { t.updatedAt = nowIso(); store.saveTask(t); }
  return t;
}

export const updateStepInput = z.object({
  taskId: z.string().uuid(), stepId: z.string().min(1).max(30),
  status: z.enum(["pending", "in_progress", "done", "blocked", "skipped"]).optional(),
  notes: z.string().max(2000).optional(), jobId: z.string().uuid().optional(), deliverableId: z.string().uuid().optional(),
  taskStatus: z.enum(["active", "completed", "abandoned"]).optional(),
});

export function updateTaskStep(store: JobStore, raw: unknown): TaskRecord {
  const p = updateStepInput.safeParse(raw);
  if (!p.success) throw validationError("Invalid update: " + p.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; "));
  const t = getTaskPlan(store, p.data.taskId);
  const s = t.steps.find(x => x.id === p.data.stepId);
  if (!s) throw notFound(`Task has no step "${p.data.stepId}". Steps: ${t.steps.map(x => x.id).join(", ")}.`);
  if (p.data.status) {
    if (p.data.status === "done") {
      const unmet = (s.dependsOn ?? []).filter(d => !["done", "skipped"].includes(t.steps.find(x => x.id === d)?.status ?? ""));
      if (unmet.length) throw validationError(`Step ${s.id} depends on unfinished step(s): ${unmet.join(", ")}.`);
    }
    s.status = p.data.status;
  }
  if (p.data.notes) s.notes = p.data.notes;
  if (p.data.jobId) { if (!store.get(p.data.jobId)) throw notFound(`Job ${p.data.jobId} not found.`); s.jobId = p.data.jobId; }
  if (p.data.deliverableId) { if (!store.getDeliverable(p.data.deliverableId)) throw notFound(`Deliverable ${p.data.deliverableId} not found.`); s.deliverableId = p.data.deliverableId; }
  if (p.data.taskStatus) t.status = p.data.taskStatus;
  else if (t.steps.every(x => x.status === "done" || x.status === "skipped")) t.status = "completed";
  t.updatedAt = nowIso();
  store.saveTask(t);
  return t;
}
