// Feedback eb1ffa02 (triage 2026-12-03 #26): auditfences could only walk the whole tree, so a
// pre-commit hook paid for every file and failed on debt it did not stage. `onlyFiles` /
// `--files` scans just the named files.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { scanTree } from "../../core/orchestrator/auditfences-scanner";
import { buildTaskIdIndex } from "../../core/orchestrator/task-id-index";
import { handleAuditFencesCommand } from "../../core/orchestrator/command-handlers/auditfences";

let workdir: string;
let specsDir: string;
let root: string;

beforeAll(() => {
  workdir = mkdtempSync(join(tmpdir(), "auditfences-only-"));
  specsDir = join(workdir, "specs");
  root = join(workdir, "src");
  mkdirSync(join(specsDir, "013-AuditManagement"), { recursive: true });
  writeFileSync(
    join(specsDir, "013-AuditManagement", "tasks.md"),
    ["| # | Task | Priority | Status |", "| 1 | T042: Audit log retention pruning | high | todo |"].join("\n"),
  );
  mkdirSync(join(root, "lib"), { recursive: true });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(
    join(root, "lib", "clean.ts"),
    [
      "// [SCOPE 013 / T042] BEGIN — Audit log retention pruning",
      "export function pruneAuditLogs(x: number) { return x; }",
      "// [SCOPE 013 / T042] END",
    ].join("\n"),
  );
  writeFileSync(join(root, "naked.ts"), "export function naked() { return 1; }\n");
  writeFileSync(join(root, "node_modules", "pkg", "index.ts"), "export function dep() { return 1; }\n");
});

afterAll(() => {
  rmSync(workdir, { recursive: true, force: true });
});

describe("auditfences onlyFiles (#26)", () => {
  it("whole-tree walk still sees the un-fenced file", () => {
    const result = scanTree({ root, taskIndex: buildTaskIdIndex(specsDir) });
    expect(result.summary.files).toBe(2);
    expect(result.summary.errors).toBeGreaterThan(0);
  });

  it("scans only the listed file, root-relative", () => {
    const result = scanTree({ root, taskIndex: buildTaskIdIndex(specsDir), onlyFiles: ["lib/clean.ts"] });
    expect(result.summary.files).toBe(1);
    expect(result.summary.errors).toBe(0);
  });

  it("accepts absolute paths and flags the un-fenced one", () => {
    const result = scanTree({ root, taskIndex: buildTaskIdIndex(specsDir), onlyFiles: [join(root, "naked.ts")] });
    expect(result.summary.files).toBe(1);
    expect(result.summary.errors).toBeGreaterThan(0);
  });

  it("skips missing, ignored and outside-root paths", () => {
    const result = scanTree({
      root,
      taskIndex: buildTaskIdIndex(specsDir),
      onlyFiles: ["gone.ts", "node_modules/pkg/index.ts", "../specs/013-AuditManagement/tasks.md", "lib"],
    });
    expect(result.summary.files).toBe(0);
  });

  it("handler passes `files` through and exits clean on a fenced file", async () => {
    const out = await handleAuditFencesCommand({
      path: root,
      specsRoot: specsDir,
      format: "json",
      files: [join(root, "lib", "clean.ts")],
    });
    expect(out.exitCode).toBe(0);
    expect(out.result?.summary.files).toBe(1);
  });
});
