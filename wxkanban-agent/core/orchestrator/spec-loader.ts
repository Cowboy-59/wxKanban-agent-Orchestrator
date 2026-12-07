import { readdirSync, readFileSync, existsSync } from "fs";
import { join } from "path";

export interface SpecTask {
  id: string;
  title: string;
  status: string;
  dependencies: string[];
}

export interface SpecBundle {
  scope: string;
  slug: string;
  dir: string;
  specText: string;
  dataModelText?: string;
  contractsText?: string;
  quickstartText?: string;
  tasksMdPath: string;
  tasks: SpecTask[];
}

export class SpecNotFoundError extends Error {
  constructor(scope: string) {
    super(`No spec directory found for scope '${scope}' under specs/`);
    this.name = "SpecNotFoundError";
  }
}

export class TaskNotFoundError extends Error {
  constructor(scope: string, task: string) {
    super(`Task '${task}' not found in specs/${scope}*/tasks.md`);
    this.name = "TaskNotFoundError";
  }
}

export class TaskBlockedByDependenciesError extends Error {
  constructor(task: string, missing: string[]) {
    super(
      `Task '${task}' cannot run: dependencies not done — missing: ${missing.join(", ")}`,
    );
    this.name = "TaskBlockedByDependenciesError";
  }
}

export function loadSpecBundle(specsRoot: string, scope: string): SpecBundle {
  let entries: string[] = [];
  try {
    entries = readdirSync(specsRoot);
  } catch {
    throw new SpecNotFoundError(scope);
  }
  const match = entries.find((e) => e.startsWith(`${scope}-`));
  if (!match) throw new SpecNotFoundError(scope);

  const dir = join(specsRoot, match);
  const slug = match.slice(scope.length + 1);
  const specPath = join(dir, "spec.md");
  if (!existsSync(specPath)) throw new SpecNotFoundError(scope);

  const specText = readFileSync(specPath, "utf-8");
  const dataModelPath = join(dir, "data-model.md");
  const quickstartPath = join(dir, "quickstart.md");
  const contractsDir = join(dir, "contracts");

  let contractsText: string | undefined;
  if (existsSync(contractsDir)) {
    try {
      const files = readdirSync(contractsDir).filter((f) =>
        f.endsWith(".json") || f.endsWith(".yaml") || f.endsWith(".yml"),
      );
      contractsText = files
        .map((f) => `# ${f}\n${readFileSync(join(contractsDir, f), "utf-8")}`)
        .join("\n\n---\n\n");
    } catch {
      contractsText = undefined;
    }
  }

  const tasksMdPath = join(dir, "tasks.md");
  if (!existsSync(tasksMdPath)) throw new SpecNotFoundError(scope);
  const tasks = parseTasks(readFileSync(tasksMdPath, "utf-8"));

  return {
    scope,
    slug,
    dir,
    specText,
    dataModelText: existsSync(dataModelPath)
      ? readFileSync(dataModelPath, "utf-8")
      : undefined,
    contractsText,
    quickstartText: existsSync(quickstartPath)
      ? readFileSync(quickstartPath, "utf-8")
      : undefined,
    tasksMdPath,
    tasks,
  };
}

const TABLE_ROW_RE =
  /^\|\s*(\d+)\s*\|\s*(T\d+)[:\s.]+([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/;
// Triage 2026-12-03 #7: createspecs writes the id in the `#` column — `| T001 | Title | prio | status |`.
const ID_TABLE_ROW_RE =
  /^\|\s*(T\d+[a-z]?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/;

// Checkbox list form: `- [ ] T004 Title` / `- [x] **T039a** [P] Title`.
const CHECKBOX_RE = /^\s*[-*]\s+\[([ xX])\]\s+\*{0,2}(T\d+[a-z]?)\*{0,2}[:\s.]+(.+?)\s*$/;
// Heading form: `### T001 — Title` (detail sections; no status, read as todo).
const HEADING_RE = /^#{2,4}\s+(T\d+[a-z]?)\b[:\s.—–-]*(.*?)\s*$/;
const stripLead = (s: string): string => s.replace(/^[—–-]\s*/, "").trim();

function parseTasks(body: string): SpecTask[] {
  const lines = body.split(/\r?\n/);
  const table: SpecTask[] = [];
  for (const line of lines) {
    const m = line.match(TABLE_ROW_RE);
    if (m) {
      table.push({ id: m[2] ?? "", title: stripLead(m[3] ?? ""), status: (m[5] ?? "").trim(), dependencies: [] });
      continue;
    }
    const byId = line.match(ID_TABLE_ROW_RE);
    if (!byId) continue;
    table.push({ id: byId[1] ?? "", title: stripLead(byId[2] ?? ""), status: (byId[4] ?? "").trim(), dependencies: [] });
  }
  // A task table is the canonical index; the `### Tnnn` sections beside it
  // detail the same tasks, so reading both would double every id.
  if (table.length > 0) return table;

  // No table: checkbox lines (duplicates kept, so the batch's duplicate-id
  // guard still fires), then headings for ids no checkbox named.
  const tasks: SpecTask[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const m = line.match(CHECKBOX_RE);
    if (!m) continue;
    const id = m[2] ?? "";
    seen.add(id);
    tasks.push({ id, title: stripLead(m[3] ?? ""), status: m[1] === " " ? "todo" : "done", dependencies: [] });
  }
  for (const line of lines) {
    const m = line.match(HEADING_RE);
    if (!m) continue;
    const id = m[1] ?? "";
    if (seen.has(id)) continue;
    seen.add(id);
    tasks.push({ id, title: stripLead(m[2] ?? ""), status: "todo", dependencies: [] });
  }
  return tasks;
}

export function findTask(bundle: SpecBundle, taskId: string): SpecTask {
  const t = bundle.tasks.find((x) => x.id === taskId);
  if (!t) throw new TaskNotFoundError(bundle.scope, taskId);
  return t;
}

export function verifyTaskUnblocked(
  bundle: SpecBundle,
  task: SpecTask,
): void {
  const missing = task.dependencies.filter((dep) => {
    const t = bundle.tasks.find((x) => x.id === dep);
    return !t || t.status.toLowerCase() !== "done";
  });
  if (missing.length > 0) {
    throw new TaskBlockedByDependenciesError(task.id, missing);
  }
}

