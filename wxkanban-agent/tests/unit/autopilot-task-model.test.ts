/**
 * SPEC-159 T026f (FR-100, D-0001) — each task helper runs on its own task's model. The task's
 * tasks.md text and files give the difficulty signals; the project's difficulty.mjs classifies them
 * and tiers.mjs names the model. The real difficulty.mjs is used; tiers.mjs is a stand-in so the
 * test never writes the real routing log.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { ANY_FILE } from "../../apps/remote-bridge/src/autopilot-children";
import { loadTaskModelRouter, taskRouteInput } from "../../apps/remote-bridge/src/autopilot-task-model";

// [SCOPE 159 / T026] BEGIN — model per task helper tests
const REPO = resolve(__dirname, "../../..");
let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "taskmodel-"));
  const dir = join(root, "_wxAI", "routing");
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(REPO, "_wxAI", "routing", "difficulty.mjs"), join(dir, "difficulty.mjs"));
  writeFileSync(
    join(dir, "tiers.mjs"),
    [
      "export const isTier = (t) => ['easy', 'moderate', 'heavy'].includes(t);",
      "export const appendRoutingEvent = () => ({});",
      "const M = { easy: 'm-easy', moderate: 'm-moderate', heavy: 'm-heavy' };",
      "export function resolveTier({ difficulty }) { return { model: M[difficulty] }; }",
    ].join("\n"),
  );
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("FR-100 task route input", () => {
  it("counts real files, criteria, and finds heavy touches", () => {
    const i = taskRouteInput("Edit `src/db/schema/x.ts` for FR-001 and FR-002, FR-001 again", ["src/db/schema/x.ts"]);
    expect(i.files).toEqual(["src/db/schema/x.ts"]);
    expect(i.acceptanceCriteria).toBe(2);
    expect(i.touches).toContain("schema");
    expect(i.filesUnknown).toBe(false);
  });

  it("marks new logic with tests, and a task whose files are unknown", () => {
    expect(taskRouteInput("Add parser. Tests: two cases.", []).newLogicWithTests).toBe(true);
    expect(taskRouteInput("Wire it", [ANY_FILE]).filesUnknown).toBe(true);
    expect(taskRouteInput("Docs only", []).filesUnknown).toBe(false);
  });

  it("plain wording touches nothing heavy", () => {
    expect(taskRouteInput("Rename a label in `apps/board.tsx`", ["apps/board.tsx"]).touches).toEqual([]);
  });
});

describe("FR-100 task model router", () => {
  it("an easy task gets the easy model; a heavy one the heavy model", async () => {
    const pick = await loadTaskModelRouter(root, "fallback");
    expect(pick(taskRouteInput("Rename a label in `apps/board.tsx`", ["apps/board.tsx"]))).toMatchObject({ difficulty: "easy", model: "m-easy" });
    expect(pick(taskRouteInput("Add login check in `src/auth.ts`", ["src/auth.ts"]))).toMatchObject({ difficulty: "heavy", model: "m-heavy" });
  });

  it("2 to 5 files is moderate; more than 5 is heavy", async () => {
    const pick = await loadTaskModelRouter(root, "fallback");
    expect(pick(taskRouteInput("Edit", ["a.ts", "b.ts"])).model).toBe("m-moderate");
    expect(pick(taskRouteInput("Edit", ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"])).model).toBe("m-heavy");
  });

  it("a task whose files are unknown is never below moderate", async () => {
    const pick = await loadTaskModelRouter(root, "fallback");
    const out = pick(taskRouteInput("Wire it", [ANY_FILE]));
    expect(out).toMatchObject({ difficulty: "moderate", model: "m-moderate" });
    expect(out.reasons[0]).toMatch(/files unknown/);
  });

  it("no routing files: every task gets the fallback model", async () => {
    const empty = mkdtempSync(join(tmpdir(), "taskmodel-none-"));
    try {
      const pick = await loadTaskModelRouter(empty, "fallback");
      expect(pick(taskRouteInput("Add login", ["src/auth.ts"]))).toMatchObject({ difficulty: "moderate", model: "fallback" });
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
// [SCOPE 159 / T026] END
