import type { GateResolver, ParkedGate, PipelineUnit, RunUnitFn, UnitRunResult } from "./autopilot-pipeline";

// [SCOPE 159 / T026] BEGIN — Child task helpers inside one scope's worktree (FR-100)
//
// A scope's Worker may split ITS OWN scope's tasks among child helpers. Children share the parent's
// worktree and report to the parent. Rules: no task crosses scopes; a task waits for the tasks it
// depends on; two tasks that touch the same file never run at once (serialized, in task order); a
// task whose dependency failed is marked waiting and never run. Pure scheduling: no git, no I/O.

/** A task's file list holding this means "files unknown": it runs alone, never beside another task. */
export const ANY_FILE = "*";

export interface ChildTask {
  id: string;
  /** Task ids (same scope) that must finish OK first. Ids not in this list count as done. */
  dependsOn?: string[];
  /** Files the task edits. Tasks sharing a file are serialized. */
  files?: string[];
  /** The scope the task belongs to; every task in one call must name the same scope. */
  scope: string;
  /** The task's own tasks.md text (its line, row or section). Feeds its model choice. */
  text?: string;
}

export type ChildStatus = "done" | "failed" | "waiting";

export interface ChildOutcome {
  task: ChildTask;
  status: ChildStatus;
  error?: string;
}

export type ChildEvent =
  | { kind: "start"; task: string }
  | { kind: "done"; task: string }
  | { kind: "failed"; task: string; error: string }
  | { kind: "waiting"; task: string; on: string };

export interface ChildRunOptions {
  /** How many helpers at once. Default: no limit beyond what the task rules allow. */
  helpers?: number;
  /** Runs one task inside the parent's worktree. A throw is a failure. */
  run: (task: ChildTask) => Promise<{ ok: boolean; error?: string }>;
  /** Every child start, finish, failure and wait goes to the parent here. */
  report?: (event: ChildEvent) => void;
}

/** Runs the scope's tasks with the rules above. Resolves with one outcome per task, in task order. */
export function runChildTasks(tasks: readonly ChildTask[], opts: ChildRunOptions): Promise<ChildOutcome[]> {
  const scopes = new Set(tasks.map((t) => t.scope));
  if (scopes.size > 1) return Promise.reject(new Error(`Tasks from ${scopes.size} scopes in one call (${[...scopes].join(", ")}). No task crosses scopes (SPEC-159 FR-100).`));
  const limit = Math.max(1, Math.floor(opts.helpers ?? Number.MAX_SAFE_INTEGER));
  const inRun = new Set(tasks.map((t) => t.id));
  const results = new Map<string, ChildOutcome>();
  const started = new Set<string>();
  const busyFiles = new Set<string>();
  let running = 0;

  return new Promise<ChildOutcome[]>((resolve) => {
    const finish = (): void => resolve(tasks.map((t) => results.get(t.id) as ChildOutcome));

    const pump = (): void => {
      // A task whose in-run dependency ended not-done is waiting, and so is anything behind it.
      let changed = true;
      while (changed) {
        changed = false;
        for (const t of tasks) {
          if (started.has(t.id) || results.has(t.id)) continue;
          const bad = (t.dependsOn ?? []).find((d) => inRun.has(d) && results.has(d) && results.get(d)?.status !== "done");
          if (bad) {
            results.set(t.id, { task: t, status: "waiting", error: `waiting on ${bad}` });
            opts.report?.({ kind: "waiting", task: t.id, on: bad });
            changed = true;
          }
        }
      }
      for (const t of tasks) {
        if (running >= limit) break;
        if (started.has(t.id) || results.has(t.id)) continue;
        if ((t.dependsOn ?? []).some((d) => inRun.has(d) && results.get(d)?.status !== "done")) continue;
        const files = t.files ?? [];
        // ANY_FILE ("touches unknown files") runs alone, in task order: nothing later jumps past it.
        if (busyFiles.has(ANY_FILE)) break;
        if (files.includes(ANY_FILE) && running > 0) break;
        if (files.some((f) => busyFiles.has(f))) continue; // same file: serialized
        started.add(t.id);
        running++;
        for (const f of files) busyFiles.add(f);
        opts.report?.({ kind: "start", task: t.id });
        void (async () => {
          let out: { ok: boolean; error?: string };
          try {
            out = await opts.run(t);
          } catch (err) {
            out = { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
          running--;
          for (const f of files) busyFiles.delete(f);
          if (out.ok) {
            results.set(t.id, { task: t, status: "done" });
            opts.report?.({ kind: "done", task: t.id });
          } else {
            const error = out.error ?? "failed";
            results.set(t.id, { task: t, status: "failed", error });
            opts.report?.({ kind: "failed", task: t.id, error });
          }
          pump();
        })();
      }
      if (results.size === tasks.length) finish();
    };
    pump();
  });
}

// T026f — the Worker's side: read the open tasks from a spec's tasks.md, and run a scope as plan + helpers.

const TASK_ID = "T\\d{3}[a-z]?";
const CODE_EXT = "(?:ts|tsx|js|jsx|mjs|cjs|json|md|sql|css|scss|html|yaml|yml|py|sh|ps1|toml)";
const CLOSED_STATUS = /^(done|complete|completed|dropped|skipped|cancel(?:l?ed)?)\b/i;

/**
 * The OPEN tasks of one spec's tasks.md, in document order. Reads the three shapes in use:
 * checklist lines (`- [ ] T001 …`), table rows (`| 1 | T001 … | prio | status |`) and `### T001 — …`
 * detail sections. A done mark in any shape closes the task; DROPPED closes it. "Depends on T00n" gives
 * dependencies; file paths with a code extension give files. No file and no `[P]` mark: files unknown,
 * so the task runs alone.
 */
export function parseTasksMd(text: string, scope: string): ChildTask[] {
  const order: string[] = [];
  const open = new Map<string, boolean>();
  const notes = new Map<string, string>();
  const parallel = new Set<string>();
  const add = (id: string, isOpen: boolean, body: string): void => {
    if (!open.has(id)) order.push(id);
    open.set(id, (open.get(id) ?? true) && isOpen && !/\bDROPPED\b/.test(body));
    notes.set(id, `${notes.get(id) ?? ""}\n${body}`);
    if (/\[P\]/.test(body)) parallel.add(id);
  };
  const check = new RegExp(`^\\s*[-*] \\[([ xX])\\]\\s+(${TASK_ID})\\b(.*)$`);
  const heading = new RegExp(`^#{2,6}\\s+(${TASK_ID})\\b(.*)$`);
  const cellId = new RegExp(`^(${TASK_ID})\\b`);
  let detail: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const c = check.exec(line);
    if (c) {
      detail = null;
      add(c[2], c[1] === " ", c[3]);
      continue;
    }
    if (/^\s*\|/.test(line)) {
      detail = null;
      const cells = line.split("|").map((s) => s.trim()).slice(1, -1);
      const i = cells.findIndex((s) => cellId.test(s));
      if (i >= 0) {
        const id = (cellId.exec(cells[i]) as RegExpExecArray)[1];
        add(id, !CLOSED_STATUS.test(cells[cells.length - 1] ?? ""), cells.slice(i).join(" | "));
      }
      continue;
    }
    const h = heading.exec(line);
    if (h) {
      detail = h[1];
      add(h[1], !/\(done\)/i.test(h[2]), h[2]);
      continue;
    }
    if (/^#/.test(line)) {
      detail = null;
      continue;
    }
    if (detail) notes.set(detail, `${notes.get(detail) ?? ""}\n${line}`);
  }
  const idIn = new RegExp(TASK_ID, "g");
  const fileIn = new RegExp(`(?:^|[\\s\`(])((?:[\\w.@-]+/)*[\\w.@-]+\\.${CODE_EXT})(?=$|[\\s\`),;:])`, "g");
  return order
    .filter((id) => open.get(id))
    .map((id) => {
      const body = notes.get(id) ?? "";
      const deps = new Set<string>();
      for (const m of body.matchAll(/Depends on ([^.;\n]*)/gi)) for (const d of m[1].match(idIn) ?? []) if (d !== id) deps.add(d);
      const files = new Set<string>();
      for (const m of body.matchAll(fileIn)) files.add(m[1].replace(/^\.\//, ""));
      const task: ChildTask = { id, scope, files: files.size > 0 ? [...files] : parallel.has(id) ? [] : [ANY_FILE], text: body.trim() };
      if (deps.size > 0) task.dependsOn = [...deps];
      return task;
    });
}

/** One session of a Worker: the plan (validateScope + createSpecs), one implement, or one task. */
export type WorkerStep =
  | { kind: "plan" }
  | { kind: "implement"; spec?: string }
  /** `files` and `text` are the task's own, from tasks.md: the runner picks the task's model from them. */
  | { kind: "task"; spec: string; task: string; files?: string[]; text?: string };

export const DEFAULT_CHILD_HELPERS = 2;

export interface ChildWorkerOptions {
  /** Builds the session runner for one step, in the Worker's worktree. */
  makeStepRunner: (step: WorkerStep) => RunUnitFn;
  /** A spec folder's tasks.md text, or null. */
  readTasks: (spec: string) => string | null;
  helpers?: number;
  /** To the Manager, through the Worker. */
  post?: (text: string) => void;
}

/** The spec folders a plan session named: bare folder names under specs/, nothing that climbs out. */
export function specsOf(res: UnitRunResult): string[] {
  const raw = (res as { specs?: unknown }).specs;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const s of raw) {
    if (typeof s !== "string") continue;
    const name = s.trim().replace(/\\/g, "/").replace(/^\.?\/?specs\//, "").replace(/\/(tasks\.md)?$/, "");
    if (/^[\w. -]+$/.test(name) && !name.includes("..") && !out.includes(name)) out.push(name);
  }
  return out;
}

/** A Worker's runner: plan first, then each spec's open tasks through the helpers (T026e), spec by spec. */
export function createChildTaskRunUnit(opts: ChildWorkerOptions): RunUnitFn {
  const helpers = Math.max(1, Math.floor(opts.helpers ?? DEFAULT_CHILD_HELPERS));
  const post = (t: string): void => opts.post?.(t);
  return async (unit: PipelineUnit, ctx: { resolveGate: GateResolver }): Promise<UnitRunResult> => {
    const tag = `SCOPE-${unit.num}`;
    const plan = await opts.makeStepRunner({ kind: "plan" })(unit, ctx);
    if (!plan.ok) return plan;
    const gates: ParkedGate[] = [...(plan.parkedGates ?? [])];
    const withGates = (r: UnitRunResult): UnitRunResult => (gates.length > 0 ? { ...r, parkedGates: gates } : r);
    const specs = specsOf(plan);
    if (specs.length === 0) {
      post(`${tag}: the plan named no spec; one implement session for the scope.`);
      const r = await opts.makeStepRunner({ kind: "implement" })(unit, ctx);
      gates.push(...(r.parkedGates ?? []));
      return withGates({ ok: r.ok, error: r.error });
    }
    for (const spec of specs) {
      const text = opts.readTasks(spec);
      const tasks = text ? parseTasksMd(text, unit.num) : [];
      if (tasks.length === 0) {
        post(`${tag} ${spec}: no open task read; one implement session for the spec.`);
        const r = await opts.makeStepRunner({ kind: "implement", spec })(unit, ctx);
        gates.push(...(r.parkedGates ?? []));
        if (!r.ok) return withGates({ ok: false, error: `${spec}: ${r.error ?? "not done"}` });
        continue;
      }
      post(`${tag} ${spec}: ${tasks.length} open task(s), up to ${helpers} helper(s).`);
      const out = await runChildTasks(tasks, {
        helpers,
        run: async (t) => {
          const r = await opts.makeStepRunner({ kind: "task", spec, task: t.id, files: t.files, text: t.text })(unit, ctx);
          gates.push(...(r.parkedGates ?? []));
          return { ok: r.ok, error: r.error };
        },
        report: (e) => {
          if (e.kind === "start") post(`${tag} helper → ${e.task}`);
          else if (e.kind === "done") post(`${tag} ${e.task} done`);
          else if (e.kind === "failed") post(`${tag} ${e.task} failed: ${e.error}`);
          else post(`${tag} ${e.task} waiting on ${e.on}`);
        },
      });
      const left = out.filter((o) => o.status !== "done");
      if (left.length > 0) {
        const list = left.map((o) => `${o.task.id} ${o.status}${o.error ? ` (${o.error})` : ""}`).join("; ");
        return withGates({ ok: false, error: `${spec}: tasks not done: ${list}` });
      }
    }
    return withGates({ ok: true });
  };
}
// [SCOPE 159 / T026] END
