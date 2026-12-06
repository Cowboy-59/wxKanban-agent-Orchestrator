// Feedback 6d4c90a9 (triage 2026-12-03 #14): a tasks.md written as a checkbox list
// or as `### Tnnn` headings parsed to zero tasks, so `implement` reported every task
// "not found" and the writer could never mark one done.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import { loadSpecBundle } from "../../core/orchestrator/spec-loader";
import { markTaskDone } from "../../core/orchestrator/tasks-md-writer";

let root = "";

function specWith(tasksMd: string): string {
  root = mkdtempSync(join(tmpdir(), "tasks-fmt-"));
  const dir = join(root, "900-Fixture");
  mkdirSync(dir);
  writeFileSync(join(dir, "spec.md"), "# Fixture\n");
  writeFileSync(join(dir, "tasks.md"), tasksMd);
  return join(dir, "tasks.md");
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

describe("tasks.md formats (6d4c90a9)", () => {
  it("reads checkbox lines with their done state", () => {
    specWith("# Tasks\n\n- [ ] T001 First\n- [x] **T002** [P] Second\n- [ ] T014 Fourteenth\n");
    const tasks = loadSpecBundle(root, "900").tasks;
    expect(tasks.map((t) => [t.id, t.title, t.status])).toEqual([
      ["T001", "First", "todo"],
      ["T002", "[P] Second", "done"],
      ["T014", "Fourteenth", "todo"],
    ]);
  });

  it("reads ### headings when there is no list, and does not double a checkbox id", () => {
    specWith("- [ ] T001 From the list\n\n### T001 — Detail\n\n### T002 — Only a heading\n");
    const tasks = loadSpecBundle(root, "900").tasks;
    expect(tasks.map((t) => [t.id, t.title])).toEqual([
      ["T001", "From the list"],
      ["T002", "Only a heading"],
    ]);
  });

  it("a task table wins over the detail headings beside it", () => {
    specWith("| # | Task | Priority | Status |\n|---|---|---|---|\n| 1 | T001 Table task | P1 | todo |\n\n### T001 — Detail\n");
    const tasks = loadSpecBundle(root, "900").tasks;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: "T001", title: "Table task", status: "todo" });
  });

  it("markTaskDone ticks the checkbox, never a longer id, and is idempotent", () => {
    const path = specWith("- [ ] T014 Fourteenth\n- [ ] T01 Short\n");
    expect(markTaskDone(path, "T01")).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe("- [ ] T014 Fourteenth\n- [x] T01 Short\n");
    expect(markTaskDone(path, "T01")).toBe(false);
  });

  it("markTaskDone ticks a bold id", () => {
    const path = specWith("- [ ] **T014** [P] Fourteenth\n");
    expect(markTaskDone(path, "T014")).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe("- [x] **T014** [P] Fourteenth\n");
  });
});
