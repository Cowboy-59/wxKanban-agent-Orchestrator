/**
 * SPEC-159 T026e (FR-100) — child task helpers inside one scope: independent tasks run together,
 * dependent ones wait, same-file ones are serialized, a failed task's dependents never run, no
 * task crosses scopes, and every step is reported to the parent.
 */
import { describe, expect, it } from "vitest";
import {
  ANY_FILE,
  createChildTaskRunUnit,
  parseTasksMd,
  runChildTasks,
  specsOf,
  type ChildEvent,
  type ChildTask,
  type WorkerStep,
} from "../../apps/remote-bridge/src/autopilot-children";
import type { UnitRunResult } from "../../apps/remote-bridge/src/autopilot-pipeline";

// [SCOPE 159 / T026] BEGIN — child helper tests
const task = (id: string, extra: Partial<ChildTask> = {}): ChildTask => ({ id, scope: "159", ...extra });

function harness(failing: string[] = []) {
  const log: string[] = [];
  const events: ChildEvent[] = [];
  let live = 0;
  let peak = 0;
  const gates = new Map<string, () => void>();
  const run = (t: ChildTask) =>
    new Promise<{ ok: boolean; error?: string }>((resolve) => {
      log.push(`start ${t.id}`);
      live++;
      peak = Math.max(peak, live);
      gates.set(t.id, () => {
        live--;
        resolve(failing.includes(t.id) ? { ok: false, error: "boom" } : { ok: true });
      });
    });
  const release = async (id: string): Promise<void> => {
    await new Promise((r) => setTimeout(r, 5));
    gates.get(id)?.();
  };
  return { log, events, run, release, report: (e: ChildEvent) => events.push(e), peak: () => peak };
}
const settle = () => new Promise((r) => setTimeout(r, 15));

describe("FR-100 child task helpers", () => {
  it("runs independent tasks together", async () => {
    const h = harness();
    const p = runChildTasks([task("T1", { files: ["a"] }), task("T2", { files: ["b"] })], { run: h.run, report: h.report });
    await settle();
    expect(h.log).toEqual(["start T1", "start T2"]);
    await h.release("T1");
    await h.release("T2");
    const out = await p;
    expect(out.map((o) => o.status)).toEqual(["done", "done"]);
    expect(h.peak()).toBe(2);
  });

  it("a dependent task waits for the task it needs", async () => {
    const h = harness();
    const p = runChildTasks([task("T1"), task("T2", { dependsOn: ["T1"] }), task("T3")], { run: h.run });
    await settle();
    expect(h.log).toEqual(["start T1", "start T3"]);
    await h.release("T1");
    await settle();
    expect(h.log).toContain("start T2");
    await h.release("T2");
    await h.release("T3");
    await p;
  });

  it("tasks sharing a file are serialized, in task order", async () => {
    const h = harness();
    const p = runChildTasks([task("T1", { files: ["x.ts"] }), task("T2", { files: ["x.ts", "y.ts"] }), task("T3", { files: ["z.ts"] })], { run: h.run });
    await settle();
    expect(h.log).toEqual(["start T1", "start T3"]); // T2 shares x.ts with T1
    await h.release("T1");
    await settle();
    expect(h.log).toContain("start T2");
    await h.release("T2");
    await h.release("T3");
    await p;
  });

  it("a failed task leaves unrelated tasks running; its dependents wait and never run", async () => {
    const h = harness(["T1"]);
    const p = runChildTasks([task("T1"), task("T2", { dependsOn: ["T1"] }), task("T3", { dependsOn: ["T2"] }), task("T4")], { run: h.run, report: h.report });
    await settle();
    await h.release("T1");
    await h.release("T4");
    const out = await p;
    expect(out.map((o) => o.status)).toEqual(["failed", "waiting", "waiting", "done"]);
    expect(h.log.some((l) => l === "start T2" || l === "start T3")).toBe(false);
    expect(h.events).toContainEqual({ kind: "waiting", task: "T2", on: "T1" });
  });

  it("reports start and finish of every run task to the parent", async () => {
    const h = harness();
    const p = runChildTasks([task("T1")], { run: h.run, report: h.report });
    await settle();
    await h.release("T1");
    await p;
    expect(h.events).toEqual([{ kind: "start", task: "T1" }, { kind: "done", task: "T1" }]);
  });

  it("the helper limit holds", async () => {
    const h = harness();
    const p = runChildTasks([task("T1"), task("T2"), task("T3")], { run: h.run, helpers: 2 });
    await settle();
    expect(h.log).toEqual(["start T1", "start T2"]);
    await h.release("T1");
    await settle();
    expect(h.log).toContain("start T3");
    await h.release("T2");
    await h.release("T3");
    await p;
    expect(h.peak()).toBe(2);
  });

  it("a thrown task is a failure, not a crash", async () => {
    const out = await runChildTasks([task("T1")], { run: async () => { throw new Error("kaput"); } });
    expect(out[0]).toMatchObject({ status: "failed", error: "kaput" });
  });

  it("refuses tasks from two scopes", async () => {
    await expect(runChildTasks([task("T1"), { id: "T2", scope: "154" }], { run: async () => ({ ok: true }) })).rejects.toThrow(/No task crosses scopes/);
  });

  it("no tasks resolves empty", async () => {
    expect(await runChildTasks([], { run: async () => ({ ok: true }) })).toEqual([]);
  });

  it("a task with unknown files runs alone, and nothing later jumps past it", async () => {
    const h = harness();
    const p = runChildTasks([task("T1", { files: ["a"] }), task("T2", { files: [ANY_FILE] }), task("T3", { files: ["c"] })], { run: h.run });
    await settle();
    expect(h.log).toEqual(["start T1"]); // T2 waits for T1 to end; T3 waits behind T2
    await h.release("T1");
    await settle();
    expect(h.log).toEqual(["start T1", "start T2"]);
    await h.release("T2");
    await settle();
    expect(h.log).toContain("start T3");
    await h.release("T3");
    await p;
    expect(h.peak()).toBe(1);
  });
});

describe("FR-100 T026f tasks.md parser", () => {
  // The parser also carries each task's own text (for its model pick); the shape tests leave it out.
  const shape = (md: string, scope: string) => parseTasksMd(md, scope).map(({ id, scope: s, files, dependsOn }) => ({ id, scope: s, files, dependsOn }));

  it("carries each task's own text for its model pick", () => {
    const md = ["- [ ] T001 Edit `src/a.ts` (FR-3)", "### T002 — Board", "Change `apps/board.tsx`. Tests: two."].join("\n");
    const [a, b] = parseTasksMd(md, "1");
    expect(a.text).toContain("Edit `src/a.ts` (FR-3)");
    expect(b.text).toContain("Change `apps/board.tsx`. Tests: two.");
  });

  it("reads checklist lines: open only, DROPPED skipped, deps, files, [P]", () => {
    const md = [
      "# Tasks",
      "- [x] T001 Done thing in src/a.ts",
      "- [ ] T002 Edit `src/b.ts` and wxkanban-agent/c.mjs (FR-1)",
      "- [ ] T003 [P] Docs, no file named",
      "- [ ] T004 Wire it; Depends on T002, T003",
      "- [ ] T005 DROPPED (Amendment A) — was: something",
    ].join("\n");
    expect(shape(md, "9")).toEqual([
      { id: "T002", scope: "9", files: ["src/b.ts", "wxkanban-agent/c.mjs"] },
      { id: "T003", scope: "9", files: [] },
      { id: "T004", scope: "9", files: [ANY_FILE], dependsOn: ["T002", "T003"] },
    ]);
  });

  it("reads table rows and ### detail sections; a done row closes its detail section", () => {
    const md = [
      "| # | Task | Priority | Status |",
      "|---|------|----------|--------|",
      "| 1 | T001 Settle rulings | critical | done (2026-11-24) |",
      "| 2 | T002 Board | high | in_progress |",
      "",
      "### T001 — Settle rulings",
      "Edit `x.ts`.",
      "### T002 — Board",
      "Change `apps/board.tsx`. Depends on T001.",
      "### T026a — Agents flag",
      "Edits `command-set.ts`.",
      "### T026b — Worktree",
      "Depends on T026a. Tests: two trees.",
      "## Notes",
      "Not a task: `ignored.ts`",
    ].join("\n");
    expect(shape(md, "159")).toEqual([
      { id: "T002", scope: "159", files: ["apps/board.tsx"], dependsOn: ["T001"] },
      { id: "T026a", scope: "159", files: ["command-set.ts"] },
      { id: "T026b", scope: "159", files: [ANY_FILE], dependsOn: ["T026a"] },
    ]);
  });

  it("does not read a column name as a file", () => {
    expect(parseTasksMd("- [ ] T001 DDL: `companyprojects.autopilotenabled`", "1")[0].files).toEqual([ANY_FILE]);
  });
});

describe("FR-100 T026f Worker: plan, then helpers", () => {
  const unit159 = { num: "159", title: "S" };
  const noGate = { resolveGate: async () => undefined };
  const TASKS = ["- [ ] T001 a in `a.ts`", "- [ ] T002 b in `b.ts`", "- [ ] T003 c; Depends on T001"].join("\n");

  function setup(results: Record<string, UnitRunResult> = {}, tasks: Record<string, string | null> = {}) {
    const steps: string[] = [];
    const posts: string[] = [];
    const key = (s: WorkerStep): string => (s.kind === "task" ? `task ${s.spec}/${s.task}` : s.kind === "implement" ? `implement ${s.spec ?? "-"}` : "plan");
    const run = createChildTaskRunUnit({
      makeStepRunner: (s) => async () => {
        steps.push(key(s));
        return results[key(s)] ?? { ok: true };
      },
      readTasks: (spec) => (spec in tasks ? tasks[spec] : null),
      post: (t) => posts.push(t),
    });
    return { run, steps, posts };
  }

  it("plans, then runs each open task in the spec through the helpers", async () => {
    const plan = { ok: true, specs: ["specs/159-x/", "160-y"] } as UnitRunResult;
    const { run, steps, posts } = setup({ plan }, { "159-x": TASKS, "160-y": "- [ ] T001 only `z.ts`" });
    expect(await run(unit159, noGate)).toEqual({ ok: true });
    expect(steps[0]).toBe("plan");
    expect(steps.slice(1, 3).sort()).toEqual(["task 159-x/T001", "task 159-x/T002"]);
    expect(steps.slice(3)).toEqual(["task 159-x/T003", "task 160-y/T001"]); // spec by spec
    expect(posts).toContain("SCOPE-159 159-x: 3 open task(s), up to 2 helper(s).");
    expect(posts).toContain("SCOPE-159 helper → T003");
  });

  it("a failed plan stops the scope; no task runs", async () => {
    const { run, steps } = setup({ plan: { ok: false, error: "invalid scope" } });
    expect(await run(unit159, noGate)).toEqual({ ok: false, error: "invalid scope" });
    expect(steps).toEqual(["plan"]);
  });

  it("no spec named: one implement session for the scope", async () => {
    const { run, steps } = setup({ plan: { ok: true } });
    expect((await run(unit159, noGate)).ok).toBe(true);
    expect(steps).toEqual(["plan", "implement -"]);
  });

  it("a spec with no readable open task: one implement session for that spec", async () => {
    const { run, steps } = setup({ plan: { ok: true, specs: ["159-x"] } as UnitRunResult }, { "159-x": "- [x] T001 done" });
    expect((await run(unit159, noGate)).ok).toBe(true);
    expect(steps).toEqual(["plan", "implement 159-x"]);
  });

  it("a failed task fails the scope, its dependent never runs, and the next spec is not started", async () => {
    const { run, steps } = setup(
      { plan: { ok: true, specs: ["159-x", "160-y"] } as UnitRunResult, "task 159-x/T001": { ok: false, error: "boom" } },
      { "159-x": TASKS, "160-y": TASKS },
    );
    const res = await run(unit159, noGate);
    expect(res.ok).toBe(false);
    expect(res.error).toBe("159-x: tasks not done: T001 failed (boom); T003 waiting (waiting on T001)");
    expect(steps).not.toContain("task 159-x/T003");
    expect(steps.some((s) => s.includes("160-y"))).toBe(false);
  });

  it("a helper's parked question comes back with the scope's result", async () => {
    const gate = { project: "p", scope: "159", question: "Which db?", blocks: "T002" };
    const { run } = setup({ plan: { ok: true, specs: ["159-x"] } as UnitRunResult, "task 159-x/T002": { ok: false, error: "parked", parkedGates: [gate] } }, { "159-x": TASKS });
    const res = await run(unit159, noGate);
    expect(res.ok).toBe(false);
    expect(res.parkedGates).toEqual([gate]);
  });

  it("specsOf keeps bare folder names and drops anything that climbs out", () => {
    expect(specsOf({ ok: true, specs: ["specs/159-x/tasks.md", "../etc", "a/b", 7, "159-x", "004-Team Assigments"] } as UnitRunResult)).toEqual(["159-x", "004-Team Assigments"]);
  });
});
// [SCOPE 159 / T026] END
