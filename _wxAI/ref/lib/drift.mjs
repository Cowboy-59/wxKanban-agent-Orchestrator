// Project Reference drift report (SCOPE-162 / SPEC-162 FR-015).
//
// `ref --drift` compares each spec's task file with the fenced code: a task marked todo that
// already has fenced code, and a task marked done with no fenced code at all. One line per
// mismatch: spec, task ID, status, fenced file count. Read only: it reads task files and code
// files and writes nothing, not even the index.
//
// By default only specs created on or after the 2026-05-13 fence baseline are checked, and the
// last line names that set and how many older specs were left out; `ref --drift --all` checks
// every spec and prints the pre-amendment report (FR-015, Amendment A). [SCOPE 162 / T025]
//
// Status comes from `specs/NNN-name/tasks.md`: the task table (header-aware, the same column
// rules as the dbpush task parser) or `- [ ] T001` / `- [x] T001` checklist lines. Fences come
// from `fencesIn` (fence-usage.mjs), the reader the fence-link entries (T006) and the Cockpit
// CodeLens use, over the same code files the symbol indexers read. A fence label carries the
// SPEC folder number, so `[SCOPE 137 / T004]` counts for SPEC-137 task T004.
//
// Plain .mjs, node built-ins only: the kit ships without node_modules.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { fencesIn } from '../../impact/fence-usage.mjs';
import { listCodeFiles } from './refresh.mjs';

// [SCOPE 162 / T014] BEGIN — Drift: task statuses from a spec's tasks.md
/** Task ID in canonical form: T plus at least three digits. */
export function taskId(n) {
  return `T${String(Number(n)).padStart(3, '0')}`;
}

/** A status cell or word as todo | in_progress | blocked | done, or '' when it is not a status. */
export function normalizeStatus(raw) {
  const v = String(raw ?? '').replace(/[*`]/g, '').trim().toLowerCase();
  if (['done', 'completed', 'complete', 'closed', 'finished', 'shipped'].includes(v)) return 'done';
  if (['in_progress', 'in progress', 'in-progress', 'doing', 'active', 'wip'].includes(v)) return 'in_progress';
  if (['blocked', 'stalled', 'waiting'].includes(v)) return 'blocked';
  if (['todo', 'to do', 'pending', 'open', 'not started'].includes(v)) return 'todo';
  return '';
}

function cells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

const SEPARATOR_RE = /^\|?\s*:?-{2,}/;
const ROW_ID_RE = /^\**T?0*(\d+)\**$/i;
const CHECK_RE = /^\s*[-*]\s+\[([ xX])\]\s+(?:\*\*|\[)?T0*(\d+)\b/;

/**
 * Task statuses in one tasks.md text: Map(taskId -> status). A table row counts when its first
 * cell is a task number (`T001`, `1`) and its Status cell (by header, else the last cell) is a
 * status word, so other tables in the file are passed over. A checklist line counts too. The
 * first status seen for a task wins (the task table comes before the details).
 */
export function parseTaskStatuses(text) {
  const out = new Map();
  const lines = String(text ?? '').split(/\r?\n/);
  let statusCol = -1;
  lines.forEach((line, i) => {
    const check = CHECK_RE.exec(line);
    if (check) {
      const id = taskId(check[2]);
      if (!out.has(id)) out.set(id, check[1] === ' ' ? 'todo' : 'done');
      return;
    }
    if (!line.trim().startsWith('|')) {
      statusCol = -1;
      return;
    }
    if (SEPARATOR_RE.test(line.trim())) return;
    const row = cells(line);
    if (SEPARATOR_RE.test((lines[i + 1] ?? '').trim())) {
      statusCol = row.findIndex((c) => /^(status|state)$/i.test(c));
      return;
    }
    const num = ROW_ID_RE.exec(row[0] ?? '');
    if (!num) return;
    const status = normalizeStatus(row[statusCol >= 0 && statusCol < row.length ? statusCol : row.length - 1]);
    const id = taskId(num[1]);
    if (status && !out.has(id)) out.set(id, status);
  });
  return out;
}

/** Spec folders with a task file: [{ folder, number, file }], folder order. */
export function listSpecTaskFiles(root) {
  const dir = join(root, 'specs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{3}-/.test(d.name) && existsSync(join(dir, d.name, 'tasks.md')))
    .map((d) => ({ folder: d.name, number: d.name.slice(0, 3), file: `specs/${d.name}/tasks.md` }))
    .sort((a, b) => a.folder.localeCompare(b.folder));
}
// [SCOPE 162 / T014] END

// [SCOPE 162 / T025] BEGIN — Drift: which specs were created on or after the fence baseline
/**
 * The fence baseline (spec 026, CodeFencing, created 2026-05-13). Specs created before it were
 * never fenced, so their done tasks show as drift by the hundred (FR-015, Amendment A).
 */
export const FENCE_BASELINE = '2026-05-13';

const DATE_RE = /\d{4}-\d{2}-\d{2}/;
const SPEC_CREATED_RE = /^[\s>*-]*\*{0,2}Created\*{0,2}\s*:?\s*\*{0,2}\s*(\d{4}-\d{2}-\d{2})/im;

/**
 * The day a spec folder was created, as YYYY-MM-DD, or '' when nothing on disk says. Read in
 * order: the `Created` line in the head of spec.md (the authored date), then `timeline.created`
 * in lifecycle.json (written when the folder is made). Reads only.
 */
export function specCreatedDate(folder, readFile) {
  try {
    const head = readFile(`specs/${folder}/spec.md`).split(/\r?\n/).slice(0, 40).join('\n');
    const m = SPEC_CREATED_RE.exec(head);
    if (m) return m[1];
  } catch {
    // no spec.md: try lifecycle.json
  }
  try {
    const j = JSON.parse(readFile(`specs/${folder}/lifecycle.json`));
    const raw = j?.timeline?.created ?? j?.createdAt ?? j?.created ?? '';
    const m = DATE_RE.exec(String(raw));
    if (m) return m[0];
  } catch {
    // no lifecycle.json either
  }
  return '';
}

/**
 * Split specs into those created on or after `baseline` (checked) and those before it (left
 * out). A spec with no date on disk is placed by its number: it counts as before the baseline
 * when its number is at or below the highest-numbered dated spec from before it, else after.
 * Spec numbers grow over time, and an undated spec is never dropped unless an older one was.
 */
export function splitAtBaseline(specs, dateOf, baseline = FENCE_BASELINE) {
  const dated = specs.map((s) => ({ s, date: dateOf(s) }));
  const lastBefore = dated.reduce((hi, d) => (d.date && d.date < baseline && Number(d.s.number) > hi ? Number(d.s.number) : hi), -1);
  const checked = [];
  const leftOut = [];
  for (const { s, date } of dated) {
    const before = date ? date < baseline : Number(s.number) <= lastBefore;
    (before ? leftOut : checked).push(s);
  }
  return { checked, leftOut };
}
// [SCOPE 162 / T025] END

// [SCOPE 162 / T014] BEGIN — Drift: fenced file count per spec and task
/** Map('NNN/Tnnn' -> number of code files holding a fence with that label). */
export function fencedFileCounts(root, { listCode = listCodeFiles, readFile = (p) => readFileSync(join(root, p), 'utf8') } = {}) {
  const byKey = new Map();
  for (const path of listCode(root)) {
    let src;
    try {
      src = readFile(path);
    } catch {
      continue;
    }
    if (!src.includes('[SCOPE')) continue;
    for (const f of fencesIn(src)) {
      const key = `${f.scope}/${taskId(f.task.slice(1))}`;
      if (!byKey.has(key)) byKey.set(key, new Set());
      byKey.get(key).add(path);
    }
  }
  return new Map([...byKey].map(([k, files]) => [k, files.size]));
}
// [SCOPE 162 / T014] END

// [SCOPE 162 / T014] BEGIN — Drift: the report
// MODIFIED-BY: [SCOPE 162 / T025] — default checks specs from the fence baseline on, last line names the set; { all: true } is the pre-amendment report
/**
 * The drift report for the project at `root`. Returns { exit: 0, data, text } where data is
 * { specs, tasks, mismatches: [{ spec, folder, task, status, fencedFiles, kind }] } and kind is
 * 'todo-fenced' or 'done-unfenced'. `deps` takes `listCode`, `readFile` and `listSpecs` seams.
 * A spec number two folders share is printed with its folder name.
 *
 * By default only specs created on or after the fence baseline are checked, data also carries
 * { set: 'post-baseline', baseline, leftOut }, and the last line names the set and the count
 * left out. With `{ all: true }` every spec is checked and the report is the pre-amendment one,
 * byte for byte. Both read only. `baseline` overrides the date (tests).
 */
export function driftReport(root, deps = {}, { all = false, baseline = FENCE_BASELINE } = {}) {
  const listed = (deps.listSpecs ?? listSpecTaskFiles)(root);
  const readFile = deps.readFile ?? ((p) => readFileSync(join(root, p), 'utf8'));
  const split = all ? { checked: listed, leftOut: [] } : splitAtBaseline(listed, (s) => specCreatedDate(s.folder, readFile), baseline);
  const specs = split.checked;
  const counts = fencedFileCounts(root, deps);
  const shared = new Set(specs.map((s) => s.number).filter((n, i, all) => all.indexOf(n) !== i));
  const mismatches = [];
  let tasks = 0;
  for (const s of specs) {
    let text;
    try {
      text = readFile(s.file);
    } catch {
      continue;
    }
    for (const [task, status] of parseTaskStatuses(text)) {
      tasks += 1;
      const fencedFiles = counts.get(`${s.number}/${task}`) ?? 0;
      const kind = status === 'todo' && fencedFiles > 0 ? 'todo-fenced' : status === 'done' && fencedFiles === 0 ? 'done-unfenced' : '';
      if (kind) mismatches.push({ spec: `SPEC-${s.number}`, folder: s.folder, task, status, fencedFiles, kind });
    }
  }
  const label = (m) => (shared.has(m.spec.slice(5)) ? `${m.spec} (${m.folder})` : m.spec);
  const plural = (n) => `${n} fenced file${n === 1 ? '' : 's'}`;
  const body = mismatches.length
    ? mismatches.map((m) => `${label(m)} ${m.task} ${m.status}, ${plural(m.fencedFiles)}`).join('\n')
    : `drift: none (${specs.length} specs, ${tasks} tasks checked)`;
  if (all) return { exit: 0, data: { specs: specs.length, tasks, mismatches }, text: body };
  const left = split.leftOut.length;
  const setLine = `checked: ${specs.length} spec${specs.length === 1 ? '' : 's'} created on or after the ${baseline} fence baseline; ${left} older spec${left === 1 ? '' : 's'} left out (--all checks every spec)`;
  return { exit: 0, data: { specs: specs.length, tasks, mismatches, set: 'post-baseline', baseline, leftOut: left }, text: `${body}\n${setLine}` };
}
// [SCOPE 162 / T014] END
