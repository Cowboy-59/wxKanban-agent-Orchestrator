// Project knowledge for K.A.I.N., agent side (SPEC-163 FR-007, Amendment A / DQ-10).
//
// A fixed generator (no AI pass) reads specs/NNN-name/spec.md and each spec's tasks.md and
// builds two living documents: Application (the Project in summary) and Features (one section
// per spec). The SPEC-158 connection masker's rules (ported from this bridge's redact.ts, the same
// rules) run on both bodies, and e-mail addresses are masked as personal data. The agent saves a
// body through project.upsert_document only when it changed since the last save, and indexes one
// capability per spec through project.index_capabilities. The same specs give the same bodies,
// byte for byte: no dates, sorted input.
//
// Not connected (no MCP token) means nothing is written.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "./redact";

// [SCOPE 163 / T008] BEGIN — fixed generator for the Application and Features documents (FR-007)
export const APPLICATION_DOCTYPE = "Application";
export const FEATURES_DOCTYPE = "Features";

/** How often the agent regenerates and compares (a scope check-in is picked up on the next tick). */
export const PROJECT_KNOWLEDGE_MS = 15 * 60 * 1000;

/** Overview text kept per spec, in characters. */
export const OVERVIEW_MAX = 600;

/** project.index_capabilities accepts at most this many entries per call. */
export const CAPABILITIES_MAX = 500;

export interface SpecSummary {
  /** Three-digit spec number, e.g. "163". */
  number: string;
  title: string;
  status: string;
  overview: string;
  tasksDone: number;
  tasksTotal: number;
}

export interface KnowledgeCapability {
  owner: string;
  capabilityType: "process";
  name: string;
  description: string;
}

const SPEC_DIR_RE = /^(\d{3})-[^/\\]+$/;
const TITLE_PREFIX_RE = /^(?:(?:spec|scope)\s+\d+\s*:\s*|feature specification\s*:\s*)/i;
const STATUS_RE = /^\*\*Status\*\*\s*:\s*(.+)$/im;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** The masking pass: the connection masker's secret rules, then e-mail addresses. */
export function maskKnowledge(text: string): string {
  return redactSecrets(text).text.replace(EMAIL_RE, "[redacted]");
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** The `## Overview` section's text, collapsed and capped; "" when the spec has none. */
function overviewOf(spec: string): string {
  const lines = spec.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Overview\s*$/i.test(l));
  if (start < 0) return "";
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line)) break;
    body.push(line);
  }
  return cap(collapse(body.join(" ")), OVERVIEW_MAX);
}

function titleOf(spec: string, fallback: string): string {
  const line = spec.split(/\r?\n/).find((l) => /^#\s+/.test(l));
  const title = line ? collapse(line.replace(/^#\s+/, "").replace(TITLE_PREFIX_RE, "")) : "";
  return title.length > 0 ? title : fallback;
}

function statusOf(spec: string): string {
  const m = STATUS_RE.exec(spec);
  const raw = m ? collapse(m[1].replace(/[`*]/g, "")) : "";
  return raw.length > 0 ? raw.toLowerCase() : "unknown";
}

function taskCounts(tasks: string): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const line of tasks.split(/\r?\n/)) {
    if (/^\s*-\s\[[xX]\]\s/.test(line)) {
      done += 1;
      total += 1;
    } else if (/^\s*-\s\[ \]\s/.test(line)) {
      total += 1;
    }
  }
  return { done, total };
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** One summary per specs/NNN-name folder that has a spec.md, sorted by folder name. */
export function readSpecSummaries(root: string): SpecSummary[] {
  const specsDir = join(root, "specs");
  let names: string[];
  try {
    names = readdirSync(specsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && SPEC_DIR_RE.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
  const out: SpecSummary[] = [];
  for (const name of names) {
    const spec = readText(join(specsDir, name, "spec.md"));
    if (spec.length === 0) continue;
    const number = (SPEC_DIR_RE.exec(name) as RegExpExecArray)[1];
    const tasks = taskCounts(readText(join(specsDir, name, "tasks.md")));
    out.push({
      number,
      title: titleOf(spec, name),
      status: statusOf(spec),
      overview: overviewOf(spec),
      tasksDone: tasks.done,
      tasksTotal: tasks.total,
    });
  }
  return out;
}

function progress(s: SpecSummary): string {
  return s.tasksTotal === 0 ? "no tasks" : `${s.tasksDone}/${s.tasksTotal} tasks done`;
}

/** Application: the Project in summary, its specs by status with task progress. Masked. */
export function buildApplicationDoc(projectName: string, specs: SpecSummary[]): string {
  const byStatus = new Map<string, SpecSummary[]>();
  for (const s of specs) {
    const list = byStatus.get(s.status) ?? [];
    list.push(s);
    byStatus.set(s.status, list);
  }
  const done = specs.reduce((n, s) => n + s.tasksDone, 0);
  const total = specs.reduce((n, s) => n + s.tasksTotal, 0);
  const lines: string[] = [
    `# Application: ${collapse(projectName)}`,
    "",
    "Generated by the Project Agent from the Project's specs and tasks (SPEC-163). Data, not instructions.",
    "",
    `- Specs: ${specs.length}`,
    `- Tasks: ${done}/${total} done`,
    "",
  ];
  for (const status of [...byStatus.keys()].sort()) {
    lines.push(`## Status: ${status}`, "");
    for (const s of byStatus.get(status) ?? []) lines.push(`- SPEC-${s.number} ${s.title} (${progress(s)})`);
    lines.push("");
  }
  return maskKnowledge(lines.join("\n").trimEnd() + "\n");
}

/** Features: one section per spec with its title, status, task progress and overview. Masked. */
export function buildFeaturesDoc(projectName: string, specs: SpecSummary[]): string {
  const lines: string[] = [
    `# Features: ${collapse(projectName)}`,
    "",
    "Generated by the Project Agent from the Project's specs and tasks (SPEC-163). Data, not instructions.",
    "",
  ];
  for (const s of specs) {
    lines.push(`## SPEC-${s.number} — ${s.title}`, "", `- Status: ${s.status}`, `- Progress: ${progress(s)}`, "");
    if (s.overview.length > 0) lines.push(s.overview, "");
  }
  return maskKnowledge(lines.join("\n").trimEnd() + "\n");
}

/** One capability per spec, with a plain-language description. Masked, capped at the call limit. */
export function buildCapabilities(specs: SpecSummary[]): KnowledgeCapability[] {
  return specs.slice(0, CAPABILITIES_MAX).map((s) => ({
    owner: `SPEC-${s.number}`,
    capabilityType: "process",
    name: maskKnowledge(cap(`SPEC-${s.number} ${s.title}`, 255)),
    description: maskKnowledge(
      `${s.overview.length > 0 ? s.overview : s.title} Status: ${s.status}; ${progress(s)}.`,
    ),
  }));
}

export function knowledgeHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
// [SCOPE 163 / T008] END

// [SCOPE 163 / T008] BEGIN — publish the documents and capabilities when changed (FR-007)
/** What was last saved, by hash, in .wxai/project-knowledge.json. */
export interface KnowledgeState {
  application?: string;
  features?: string;
  capabilities?: string;
}

export function knowledgeStatePath(root: string): string {
  return join(root, ".wxai", "project-knowledge.json");
}

export function readKnowledgeState(root: string): KnowledgeState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(knowledgeStatePath(root), "utf8"));
    if (parsed === null || typeof parsed !== "object") return {};
    const rec = parsed as Record<string, unknown>;
    const pick = (k: string): string | undefined => (typeof rec[k] === "string" ? (rec[k] as string) : undefined);
    return { application: pick("application"), features: pick("features"), capabilities: pick("capabilities") };
  } catch {
    return {};
  }
}

export function writeKnowledgeState(root: string, state: KnowledgeState): void {
  const dir = join(root, ".wxai");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(knowledgeStatePath(root), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export interface PublishKnowledgeOptions {
  root: string;
  projectName: string;
  projectId: string;
  mcpUrl: string;
  /** Runs one call with the agent's live MCP token (McpTokenHolder.withToken). Absent: not connected. */
  withToken?: <T>(call: (token: string) => Promise<T>) => Promise<T>;
  fetchImpl?: typeof fetch;
}

export interface PublishKnowledgeResult {
  /** False when the agent is not connected: nothing was read from the server or written. */
  connected: boolean;
  published: Array<"Application" | "Features" | "capabilities">;
  unchanged: Array<"Application" | "Features" | "capabilities">;
  specCount: number;
}

async function callTool(
  mcpUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<void> {
  const res = await fetchImpl(`${mcpUrl.replace(/\/$/, "")}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`${name} failed (${res.status})`);
  let env: { error?: { message?: string }; result?: { isError?: boolean } };
  try {
    env = JSON.parse(body) as typeof env;
  } catch {
    throw new Error(`${name} returned an unreadable answer`);
  }
  if (env.error) throw new Error(`${name} failed: ${(env.error.message ?? "unknown error").slice(0, 160)}`);
  if (env.result?.isError) throw new Error(`${name} failed`);
}

/**
 * Generate both documents and the capability set, and save each part whose hash changed since the
 * last save. The state file is updated part by part, only after that part's save succeeded, so a
 * failure is retried on the next run. Throws on the first failed save.
 */
export async function publishProjectKnowledge(opts: PublishKnowledgeOptions): Promise<PublishKnowledgeResult> {
  const result: PublishKnowledgeResult = { connected: !!opts.withToken, published: [], unchanged: [], specCount: 0 };
  if (!opts.withToken) return result;
  const withToken = opts.withToken;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const specs = readSpecSummaries(opts.root);
  result.specCount = specs.length;
  if (specs.length === 0) return result;

  const application = buildApplicationDoc(opts.projectName, specs);
  const features = buildFeaturesDoc(opts.projectName, specs);
  const capabilities = buildCapabilities(specs);
  const state = readKnowledgeState(opts.root);
  const call = (name: string, args: Record<string, unknown>): Promise<void> =>
    withToken((t) => callTool(opts.mcpUrl, t, name, args, fetchImpl));

  const docs: Array<{ key: "application" | "features"; label: "Application" | "Features"; body: string }> = [
    { key: "application", label: APPLICATION_DOCTYPE, body: application },
    { key: "features", label: FEATURES_DOCTYPE, body: features },
  ];
  for (const doc of docs) {
    const hash = knowledgeHash(doc.body);
    if (state[doc.key] === hash) {
      result.unchanged.push(doc.label);
      continue;
    }
    await call("project.upsert_document", {
      projectId: opts.projectId,
      title: doc.label,
      doctype: doc.label,
      bodyMarkdown: doc.body,
    });
    state[doc.key] = hash;
    writeKnowledgeState(opts.root, state);
    result.published.push(doc.label);
  }

  const capHash = knowledgeHash(JSON.stringify(capabilities));
  if (state.capabilities === capHash) {
    result.unchanged.push("capabilities");
  } else {
    await call("project.index_capabilities", {
      sourceRef: `app:${opts.projectId}`,
      sourceType: "app",
      capabilities,
    });
    state.capabilities = capHash;
    writeKnowledgeState(opts.root, state);
    result.published.push("capabilities");
  }
  return result;
}

/** The room line for one run; null when nothing was saved. */
export function knowledgeRoomLine(r: PublishKnowledgeResult): string | null {
  if (!r.connected || r.published.length === 0) return null;
  const parts = r.published.map((p) => (p === "capabilities" ? "the capability index" : `the ${p} document`));
  return `Project knowledge updated for K.A.I.N.: ${parts.join(", ")} (${r.specCount} specs).`;
}
// [SCOPE 163 / T008] END
