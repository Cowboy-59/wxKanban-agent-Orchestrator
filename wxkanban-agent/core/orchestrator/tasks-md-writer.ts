import { readFileSync, writeFileSync, renameSync } from "fs";
import { dirname, join } from "path";

// SPEC-058 T034 (DECISIONS.md G12): the table writer used to rewrite the second cell after the
// task-ID cell whatever the columns were, so an ID-first table (`| T001 | Task | Priority | Status |`)
// lost its Priority and a 5-column table lost its FR column. It now finds Status from the table's
// header row, matches the row the way spec-loader reads it (ID in the first cell, or a number then
// a cell starting with the ID), and leaves every other cell byte-for-byte unchanged.
const SEPARATOR_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

// [SCOPE 058 / T034] BEGIN — Follow-up — fix `markTaskDone` (`wxkanban-agent/core/orches…
function splitCells(line: string): string[] { return line.split(/(?<!\\)\|/); }
// [SCOPE 058 / T034] END

// [SCOPE 058 / T034] BEGIN — Follow-up — fix `markTaskDone` (`wxkanban-agent/core/orches…
function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
// [SCOPE 058 / T034] END

// [SCOPE 058 / T034] BEGIN — Follow-up — fix `markTaskDone` (`wxkanban-agent/core/orches…
function isTaskRow(cells: string[], taskId: string): boolean { const id = new RegExp(`^[*\`]*${escapeRe(taskId)}[*\`]*(?![\\w])`); const first = (cells[1] ?? "").trim(); if (id.test(first)) return true; return /^\d+$/.test(first) && id.test((cells[2] ?? "").trim()); }
// [SCOPE 058 / T034] END

// [SCOPE 058 / T034] BEGIN — Follow-up — fix `markTaskDone` (`wxkanban-agent/core/orches…
function statusColumn(lines: string[], row: number): number { let top = row; while (top > 0 && (lines[top - 1] ?? "").trim().startsWith("|")) top--; if (top + 1 >= row || !SEPARATOR_RE.test(lines[top + 1] ?? "")) return -1; return splitCells(lines[top] ?? "").findIndex((c, i) => i > 0 && c.replace(/[*_`]/g, "").trim().toLowerCase() === "status"); }
// [SCOPE 058 / T034] END

// [SCOPE 058 / T034] BEGIN — Follow-up — fix `markTaskDone` (`wxkanban-agent/core/orches…
export function markTaskDone(tasksMdPath: string, taskId: string): boolean {
  const body = readFileSync(tasksMdPath, "utf-8");
  const lines = body.split(/\r?\n/);
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.trim().startsWith("|")) continue;
    const cells = splitCells(line);
    if (!isTaskRow(cells, taskId)) continue;
    const col = statusColumn(lines, i);
    if (col < 1 || col >= cells.length - 1) continue;
    const current = (cells[col] ?? "").trim().toLowerCase();
    if (/^done(?![\w])/.test(current)) return false;
    cells[col] = (cells[col] ?? "").replace(/^(\s*)(.*?)(\s*)$/, "$1done$3");
    lines[i] = cells.join("|");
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
// [SCOPE 058 / T034] END
