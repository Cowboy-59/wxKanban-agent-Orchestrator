import { readFileSync, writeFileSync, renameSync } from "fs";
import { dirname, join } from "path";

export function markTaskDone(tasksMdPath: string, taskId: string): boolean {
  const body = readFileSync(tasksMdPath, "utf-8");
  const lines = body.split(/\r?\n/);
  let changed = false;
  const re = new RegExp(`^(\\|.*${taskId}[:\\s.][^|]*\\|[^|]*\\|\\s*)([^|]+?)(\\s*\\|.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const m = line.match(re);
    if (!m) continue;
    const current = (m[2] ?? "").trim().toLowerCase();
    if (current === "done") return false;
    lines[i] = `${m[1]}done${m[3]}`;
    changed = true;
    break;
  }
  if (!changed) {
    // Checkbox-style tasks.md (feedback 6d4c90a9): `- [ ] **T014** …` → `- [x] **T014** …`.
    // Same shape spec-loader's parseTasks reads; the id must end at a word boundary so T01 never
    // ticks T014.
    const box = new RegExp(`^(\\s*[-*]\\s+\\[)([ xX])(\\]\\s+\\*{0,2}${taskId}\\*{0,2}(?![\\w]))`);
    for (let i = 0; i < lines.length; i++) {
      const m = (lines[i] ?? "").match(box);
      if (!m) continue;
      if (m[2] !== " ") return false;
      lines[i] = (lines[i] ?? "").replace(box, `$1x$3`);
      changed = true;
      break;
    }
  }
  if (!changed) return false;
  const tmpPath = join(dirname(tasksMdPath), `.${taskId}.tasks.tmp`);
  writeFileSync(tmpPath, lines.join("\n"));
  renameSync(tmpPath, tasksMdPath);
  return true;
}
