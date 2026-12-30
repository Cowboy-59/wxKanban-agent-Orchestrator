// Triage 2026-12-25, the fixes that waited on the owner's yes:
//   G57  (feedback 7ea95d6f): a fence line with a plain dash is still read as a fence.
//   G12b (feedback f25d5856 / 1a44a0ca): a named file the audit cannot read is reported, not skipped in silence.
//   G127 (feedback 90024a27): the autopilot run state is saved under "Docs" as well as "docs", and a
//        failed write never throws.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { emitFence, parseFences } from "../../core/orchestrator/fence-emitter";
import { promoteWarningsToErrors, scanTree } from "../../core/orchestrator/auditfences-scanner";
import { buildTaskIdIndex } from "../../core/orchestrator/task-id-index";
import {
  loadAutopilotState,
  resolveAutopilotStateFile,
  saveAutopilotState,
  type AutopilotRunState,
} from "../../apps/remote-bridge/src/autopilot-skip";

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "triage-1225-held-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workdir, { recursive: true, force: true });
});

describe("G57: fence lines typed without an em dash", () => {
  const body = "export function pruneAuditLogs(x: number) { return x; }";

  for (const dash of ["—", "–", "--", "-"]) {
    it(`reads a BEGIN line written with "${dash}"`, () => {
      const src = [`// [SCOPE 013 / T042] BEGIN ${dash} Audit log retention pruning`, body, "// [SCOPE 013 / T042] END"].join("\n");
      const { fences } = parseFences(src);
      expect(fences).toHaveLength(1);
      expect(fences[0]?.ownerScope).toBe("013");
      expect(fences[0]?.ownerTask).toBe("T042");
      expect(fences[0]?.description).toBe("Audit log retention pruning");
    });
  }

  it("reads a MODIFIED-BY line written with a plain dash", () => {
    const src = [
      "// [SCOPE 013 / T042] BEGIN - Audit log retention pruning",
      "// [SCOPE 014 / T003] MODIFIED-BY - keeps the last 90 days",
      body,
      "// [SCOPE 013 / T042] END",
    ].join("\n");
    const { fences } = parseFences(src);
    expect(fences[0]?.modifiedBy).toHaveLength(1);
    expect(fences[0]?.modifiedBy[0]?.description).toBe("keeps the last 90 days");
  });

  it("a description that holds a dash of its own is kept whole", () => {
    const src = ["// [SCOPE 013 / T042] BEGIN - Audit log - retention pruning", body, "// [SCOPE 013 / T042] END"].join("\n");
    expect(parseFences(src).fences[0]?.description).toBe("Audit log - retention pruning");
  });

  it("still writes the em dash", () => {
    const out = emitFence({
      filepath: "a.ts",
      currentContent: null,
      proposedContent: body,
      ownerScope: "013",
      ownerTask: "T042",
      description: "Audit log retention pruning",
      existingFences: [],
    });
    expect(out.content.split("\n")[0]).toBe("// [SCOPE 013 / T042] BEGIN — Audit log retention pruning");
  });
});

describe("G12b: a named file the audit cannot read", () => {
  let root: string;
  let specsDir: string;

  beforeEach(() => {
    root = join(workdir, "src");
    specsDir = join(workdir, "specs");
    mkdirSync(root, { recursive: true });
    mkdirSync(specsDir, { recursive: true });
    writeFileSync(join(root, "Main.kt"), "fun main() { println(1) }\n");
    writeFileSync(join(root, "Program.cs"), "class Program { }\n");
    writeFileSync(join(root, "lib.rs"), "pub fn f() -> i32 { 1 }\n");
    writeFileSync(join(root, "logo.png"), "not source");
    writeFileSync(join(root, "package.json"), "{}\n");
  });

  it("reports each Kotlin, C# and Rust file as not audited", () => {
    const result = scanTree({ root, taskIndex: buildTaskIdIndex(specsDir), onlyFiles: ["Main.kt", "Program.cs", "lib.rs"] });
    const unsupported = result.findings.filter((f) => f.code === "UNSUPPORTED_FILE_TYPE");
    expect(unsupported.map((f) => f.file).sort()).toEqual(["Main.kt", "Program.cs", "lib.rs"]);
    expect(unsupported.every((f) => f.severity === "warning")).toBe(true);
    expect(unsupported[0]?.message).toContain("not audited");
    expect(result.summary.files).toBe(0);
    expect(result.summary.warnings).toBe(3);
  });

  it("says nothing about a file that is not source code", () => {
    const result = scanTree({ root, taskIndex: buildTaskIdIndex(specsDir), onlyFiles: ["logo.png", "package.json"] });
    expect(result.findings).toEqual([]);
  });

  it("stays a warning under --strict, so a project in those languages is not held red", () => {
    const result = promoteWarningsToErrors(scanTree({ root, taskIndex: buildTaskIdIndex(specsDir), onlyFiles: ["Main.kt"] }));
    expect(result.summary.errors).toBe(0);
    expect(result.summary.warnings).toBe(1);
  });
});

describe("G127: autopilot run state and the docs folder's spelling", () => {
  const state: AutopilotRunState = { mode: "autopilot", skips: [], currentScope: "010", currentStep: "running" };

  it("writes into an existing Docs folder and reads it back", () => {
    mkdirSync(join(workdir, "Docs"));
    expect(saveAutopilotState(workdir, state)).toBe(true);
    expect(existsSync(join(workdir, "Docs", "GOD-State-Autopilot.json"))).toBe(true);
    expect(readdirSync(workdir)).toEqual(["Docs"]);
    expect(loadAutopilotState(workdir).currentScope).toBe("010");
  });

  it("prefers the exact spelling when both folders exist", () => {
    mkdirSync(join(workdir, "docs"));
    expect(resolveAutopilotStateFile(workdir)).toBe(join(workdir, "docs", "GOD-State-Autopilot.json"));
  });

  it("creates docs when the project has no such folder", () => {
    expect(saveAutopilotState(workdir, state)).toBe(true);
    expect(existsSync(join(workdir, "docs", "GOD-State-Autopilot.json"))).toBe(true);
  });

  it("returns false, with one stderr line, when the file cannot be written", () => {
    writeFileSync(join(workdir, "docs"), "a file where the folder should be");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(() => saveAutopilotState(workdir, state)).not.toThrow();
    expect(saveAutopilotState(workdir, state)).toBe(false);
    expect(String(stderr.mock.calls[0]?.[0])).toContain("run state not saved");
  });
});
