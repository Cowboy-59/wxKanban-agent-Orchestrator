// SPEC-058 T034 (DECISIONS.md G12): markTaskDone finds the Status column from the header,
// whatever the table's shape, and never touches another cell.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import { markTaskDone } from "../../core/orchestrator/tasks-md-writer";

let dir = "";

// [SCOPE 058 / T034] BEGIN — Follow-up — fix `markTaskDone` (`wxkanban-agent/core/orches…
function tasksFile(body: string): string {
  dir = mkdtempSync(join(tmpdir(), "tasks-status-col-"));
  const path = join(dir, "tasks.md");
  writeFileSync(path, body);
  return path;
}
// [SCOPE 058 / T034] END

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("markTaskDone — Status column from the header (T034)", () => {
  it("ID-first 4-column table (createspecs shape, SPEC-167..174): Priority kept, Status flipped", () => {
    const path = tasksFile("# Tasks\n\n| # | Task | Priority | Status |\n|---|------|----------|--------|\n| T001 | First (FR-001) | high | todo |\n| T002 | Second | medium | todo |\n");
    expect(markTaskDone(path, "T001")).toBe(true);
    const after = readFileSync(path, "utf-8");
    expect(after).toContain("| T001 | First (FR-001) | high | done |");
    expect(after).toContain("| T002 | Second | medium | todo |");
  });

  it("ID-first 5-column table (SPEC-058 shape): FR / SC kept, Status flipped", () => {
    const path = tasksFile("| # | Task | FR / SC | Priority | Status |\n|---|---|---|---|---|\n| T030 | Ship hooks | FR-007 | medium | pending |\n");
    expect(markTaskDone(path, "T030")).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe("| # | Task | FR / SC | Priority | Status |\n|---|---|---|---|---|\n| T030 | Ship hooks | FR-007 | medium | done |\n");
  });

  it("index-first table (`| 1 | T001: … |`) still works", () => {
    const path = tasksFile("| # | Task | Priority | Status |\n|---|---|---|---|\n| 1 | T001: Sample task | high | todo |\n");
    expect(markTaskDone(path, "T001")).toBe(true);
    expect(readFileSync(path, "utf-8")).toContain("| 1 | T001: Sample task | high | done |");
  });

  it("Status need not be last, and header formatting is ignored", () => {
    const path = tasksFile("| ID | **Status** | Task | Owner |\n| :-- | :-: | --- | --- |\n| T005 | todo | Do it | ann |\n");
    expect(markTaskDone(path, "T005")).toBe(true);
    expect(readFileSync(path, "utf-8")).toContain("| T005 | done | Do it | ann |");
  });

  it("never matches an ID mentioned in another row's text, nor a longer ID", () => {
    const path = tasksFile("| # | Task | Priority | Status |\n|---|---|---|---|\n| T002 | Depends on T001 finishing | high | todo |\n| T0011 | Longer id | high | todo |\n| T001 | Target | low | todo |\n");
    expect(markTaskDone(path, "T001")).toBe(true);
    const after = readFileSync(path, "utf-8");
    expect(after).toContain("| T002 | Depends on T001 finishing | high | todo |");
    expect(after).toContain("| T0011 | Longer id | high | todo |");
    expect(after).toContain("| T001 | Target | low | done |");
  });

  it("a status already starting with done (with a note) counts as done and is left alone", () => {
    const body = "| # | Task | Priority | Status |\n|---|---|---|---|\n| T003 | Third | high | done — verified live |\n";
    const path = tasksFile(body);
    expect(markTaskDone(path, "T003")).toBe(false);
    expect(readFileSync(path, "utf-8")).toBe(body);
  });

  it("skips a table without a Status column and uses the one that has it", () => {
    const path = tasksFile("## Phase map\n\n| # | Task | Phase |\n|---|---|---|\n| T004 | Fourth | 2 |\n\n## Tasks\n\n| # | Task | Priority | Status |\n|---|---|---|---|\n| T004 | Fourth | high | todo |\n");
    expect(markTaskDone(path, "T004")).toBe(true);
    const after = readFileSync(path, "utf-8");
    expect(after).toContain("| T004 | Fourth | 2 |");
    expect(after).toContain("| T004 | Fourth | high | done |");
  });

  it("writes nothing for a table with no header row", () => {
    const body = "| T006 | Sixth | high | todo |\n";
    const path = tasksFile(body);
    expect(markTaskDone(path, "T006")).toBe(false);
    expect(readFileSync(path, "utf-8")).toBe(body);
  });

  it("keeps escaped pipes inside a cell intact", () => {
    const path = tasksFile("| # | Task | Priority | Status |\n|---|---|---|---|\n| T007 | Use `a \\| b` | high | todo |\n");
    expect(markTaskDone(path, "T007")).toBe(true);
    expect(readFileSync(path, "utf-8")).toContain("| T007 | Use `a \\| b` | high | done |");
  });

  it("keeps the cell's surrounding whitespace and every other byte", () => {
    const body = "| # | Task | Priority | Status |\n|---|---|---|---|\n| T008 |  Spaced  |  high  |   todo   |\n";
    const path = tasksFile(body);
    expect(markTaskDone(path, "T008")).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe(body.replace("   todo   ", "   done   "));
  });
});
