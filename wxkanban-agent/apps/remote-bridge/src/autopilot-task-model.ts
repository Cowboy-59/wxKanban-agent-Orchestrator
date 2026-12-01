import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ANY_FILE } from "./autopilot-children";

// [SCOPE 159 / T026] BEGIN — Model per task helper: each task's own difficulty picks its model (FR-100, D-0001)
//
// A Worker's model is picked once per scope (autopilot-worker.ts loadModelRouter). Its task helpers
// pick their own: the task's tasks.md text and files go through `_wxAI/routing/difficulty.mjs`
// classify, then `tiers.mjs` resolveTier names the model (and logs the choice to
// decisions/routing-log.jsonl, as every routed agent does). An easy task in a heavy scope runs on the
// cheap model. A task whose files are unknown is never classed below moderate: its size is not known.

export type Difficulty = "easy" | "moderate" | "heavy";

export interface TaskRouteInput {
  files: string[];
  acceptanceCriteria: number;
  touches: string[];
  newLogicWithTests: boolean;
  /** The task names no file: its size is unknown. */
  filesUnknown: boolean;
}

const TOUCH_WORDS: ReadonlyArray<[string, RegExp]> = [
  ["security", /\b(security|secrets?|encrypt\w*|credential\w*|permission\w*|rbac|csrf|xss)\b/i],
  ["auth", /\b(auth\w*|login|password\w*|jwt|session tokens?|oauth)\b/i],
  ["money", /\b(billing|invoice\w*|payments?|stripe|pric(e|es|ing)|subscriptions?|refunds?)\b/i],
  ["schema", /\b(schema|drizzle|tables?|columns?|indexe?s?)\b|\bsrc\/db\//i],
  ["migration", /\b(migrations?|migrate|ddl|alter table)\b|\.sql\b/i],
  ["production", /\b(production|prod db|deploy\w*)\b/i],
];

/** The difficulty signals a task's own tasks.md text and file list give. Pure. */
export function taskRouteInput(text: string, files: readonly string[]): TaskRouteInput {
  const real = files.filter((f) => f !== ANY_FILE);
  const touches = TOUCH_WORDS.filter(([, re]) => re.test(text) || real.some((f) => re.test(f))).map(([t]) => t);
  return {
    files: real,
    acceptanceCriteria: new Set(text.match(/\bFR-\d+\b/g) ?? []).size,
    touches,
    newLogicWithTests: /\b(tests?|vitest|playwright)\b/i.test(text) || real.some((f) => /\.test\.|\/tests?\//.test(f)),
    filesUnknown: files.length === 0 ? false : real.length === 0,
  };
}

export interface TaskModelChoice {
  difficulty: Difficulty;
  model: string;
  reasons: string[];
}

/**
 * Loads the project's own difficulty.mjs and tiers.mjs. The returned function picks the model for
 * one task. Any miss (no routing files, a throw) gives the fallback model, class "moderate".
 */
export async function loadTaskModelRouter(root: string, fallback: string): Promise<(input: TaskRouteInput) => TaskModelChoice> {
  const miss = (why: string): TaskModelChoice => ({ difficulty: "moderate", model: fallback, reasons: [why] });
  try {
    const url = (f: string): string => pathToFileURL(join(root, "_wxAI", "routing", f)).href;
    const { classify } = (await import(url("difficulty.mjs"))) as {
      classify: (i: Omit<TaskRouteInput, "filesUnknown">) => { difficulty: Difficulty; reasons: string[] };
    };
    const { resolveTier } = (await import(url("tiers.mjs"))) as { resolveTier: (i: { difficulty: Difficulty; root: string }) => { model: string } };
    return (input) => {
      try {
        const { filesUnknown, ...signals } = input;
        const c = classify(signals);
        const difficulty: Difficulty = filesUnknown && c.difficulty === "easy" ? "moderate" : c.difficulty;
        const reasons = difficulty === c.difficulty ? c.reasons : ["files unknown (not below moderate)"];
        return { difficulty, model: resolveTier({ difficulty, root }).model || fallback, reasons };
      } catch (err) {
        return miss(`routing failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
  } catch {
    return () => miss("routing files not found");
  }
}
// [SCOPE 159 / T026] END
