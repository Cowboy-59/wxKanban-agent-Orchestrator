import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { GateResolver, ParkedGate, PipelineUnit, RunUnitFn, UnitRunResult } from "./autopilot-pipeline";
import type { UnitRow, UnitState } from "./parallel-status";
import type { WorktreeService } from "./autopilot-worktree";

// [SCOPE 159 / T026] BEGIN — Workers: one per scope, in its own worktree, in constant contact with the Manager (FR-100)
//
// The Manager is the Project Agent. A Worker runs one scope (the SPEC-154 engine) inside that scope's
// worktree and posts to the Manager at every unit change (validateScope → createSpecs → implement),
// question, block and finish. A Worker that goes quiet past the interval shows unhealthy on the
// Parallel Agents panel and the Manager may stop it. Workers do not run git commit (their hook denies
// it): the Manager commits on the scope's branch and merges at scope end. A merge conflict parks the
// scope and posts the files; it is never resolved here. Worker-to-worker messages are information only.

/** Silent this long (ms) and a Worker shows unhealthy. */
export const DEFAULT_SILENT_AFTER_MS = 5 * 60 * 1000;

interface Tracked {
  scope: string;
  agent: string;
  worktree: string;
  state: UnitState;
  question?: string;
  lastSeen: number;
  controller: AbortController;
  stopped: boolean;
}

export interface WorkerMonitorOptions {
  silentAfterMs?: number;
  now?: () => number;
}

/** Tracks every live Worker: when it last spoke, its state, and a way to stop it. */
export class WorkerMonitor {
  private readonly workers = new Map<string, Tracked>();
  private readonly silentAfterMs: number;
  private readonly now: () => number;

  constructor(opts: WorkerMonitorOptions = {}) {
    this.silentAfterMs = opts.silentAfterMs ?? DEFAULT_SILENT_AFTER_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Start tracking a Worker. Returns the signal the Worker's run must honour. */
  begin(scope: string, agent: string, worktree: string): AbortSignal {
    const controller = new AbortController();
    this.workers.set(scope, { scope, agent, worktree, state: "running", lastSeen: this.now(), controller, stopped: false });
    return controller.signal;
  }

  /** The Worker spoke: it is alive. */
  touch(scope: string): void {
    const w = this.workers.get(scope);
    if (w) w.lastSeen = this.now();
  }

  setState(scope: string, state: UnitState, question?: string): void {
    const w = this.workers.get(scope);
    if (!w) return;
    w.state = state;
    w.question = question;
    w.lastSeen = this.now();
  }

  end(scope: string): void {
    this.workers.delete(scope);
  }

  /** Scopes whose Worker has been silent past the interval. A parked or finished Worker is waiting on someone else, not silent. */
  unhealthy(): string[] {
    const t = this.now();
    return [...this.workers.values()].filter((w) => w.state === "running" && t - w.lastSeen > this.silentAfterMs).map((w) => w.scope);
  }

  /** The Manager stops one Worker. True when it was running and is now told to stop. */
  stop(scope: string): boolean {
    const w = this.workers.get(scope);
    if (!w || w.stopped) return false;
    w.stopped = true;
    w.controller.abort();
    return true;
  }

  wasStopped(scope: string): boolean {
    return this.workers.get(scope)?.stopped === true;
  }

  /** Rows for the Parallel Agents panel, with the real worktree path. A silent Worker says so. */
  rows(): UnitRow[] {
    const bad = new Set(this.unhealthy());
    return [...this.workers.values()].map((w) => ({
      unit: `SCOPE-${w.scope}`,
      agent: bad.has(w.scope) ? `${w.agent} — SILENT, unhealthy` : w.stopped ? `${w.agent} — stopping` : w.agent,
      worktree: w.worktree,
      state: w.state,
      question: w.question,
    }));
  }
}

/** The pipeline stage a Worker's SDK message announces (a Skill call to validateScope, createSpecs or implement), or null. */
export function stageOf(msg: unknown): string | null {
  const m = msg as { type?: string; message?: { content?: unknown } } | null;
  if (!m || m.type !== "assistant" || !Array.isArray(m.message?.content)) return null;
  for (const block of m.message.content as Array<{ type?: string; name?: string; input?: { skill?: unknown } }>) {
    if (block?.type === "tool_use" && block.name === "Skill" && typeof block.input?.skill === "string") {
      const s = block.input.skill.replace(/^.*:/, "");
      if (/^(validateScope|createSpecs|implement)$/i.test(s)) return s;
    }
  }
  return null;
}

/** What the Worker's runner is given. `activity` is how it tells the Manager it is alive, and what stage it is in. */
export interface WorkerRunnerContext {
  cwd: string;
  model: string;
  signal: AbortSignal;
  /** Call on every message the session produces; pass the stage when the message names one. */
  activity: (stage?: string | null) => void;
}

export interface WorkerOptions {
  worktrees: WorktreeService;
  monitor: WorkerMonitor;
  /** The Manager's channel (the room). */
  post: (text: string) => void;
  /** Builds the runner that works one scope inside `ctx.cwd`. */
  makeRunner: (ctx: WorkerRunnerContext) => RunUnitFn;
  /** The model for this scope (difficulty.mjs → tiers.mjs). */
  modelFor: (unit: PipelineUnit) => string;
  project: string;
  /** Called once the Worker's worktree exists, with its path (feeds the Parallel Agents panel row). */
  onStart?: (unit: PipelineUnit, worktree: string) => void;
}

/**
 * The model per Worker (D-0001): the scope's own FR count goes through `_wxAI/routing/difficulty.mjs`
 * classify, never below "moderate" (a scope is whole pipeline work), then `tiers.mjs` resolveTier names
 * the model. Loaded from the project's own copy at run time. Any miss returns the fallback model.
 */
export async function loadModelRouter(root: string, fallback: string): Promise<(unit: PipelineUnit) => string> {
  try {
    const url = (f: string): string => pathToFileURL(join(root, "_wxAI", "routing", f)).href;
    const { classify } = (await import(url("difficulty.mjs"))) as { classify: (i: { acceptanceCriteria: number }) => { difficulty: string } };
    const { resolveTier } = (await import(url("tiers.mjs"))) as { resolveTier: (i: { difficulty: string; root: string }) => { model: string } };
    return (unit) => {
      try {
        const frs = new Set((unit.text ?? "").match(/\bFR-\d+\b/g) ?? []).size;
        const d = classify({ acceptanceCriteria: frs }).difficulty;
        return resolveTier({ difficulty: d === "easy" ? "moderate" : d, root }).model || fallback;
      } catch {
        return fallback;
      }
    };
  } catch {
    return () => fallback;
  }
}

const failure = (error: string): UnitRunResult => ({ ok: false, error });

/** A RunUnitFn that runs each scope as a Worker. Plug it into runPipeline with `agents`. */
export function createWorkerRunUnit(opts: WorkerOptions): RunUnitFn {
  const { worktrees, monitor, post } = opts;
  return async (unit: PipelineUnit, ctx: { resolveGate: GateResolver }): Promise<UnitRunResult> => {
    const tag = `SCOPE-${unit.num}`;
    let wt;
    try {
      wt = worktrees.create(unit.num);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      post(`${tag} Worker could not start: ${error}`);
      return failure(error);
    }
    const model = opts.modelFor(unit);
    const signal = monitor.begin(unit.num, `Worker ${tag} (${model})`, wt.path);
    opts.onStart?.(unit, wt.path);
    post(`${tag} Worker started in ${wt.path} on ${model}.`);

    let stage = "";
    const activity = (s?: string | null): void => {
      monitor.touch(unit.num);
      if (s && s !== stage) {
        stage = s;
        post(`${tag} → ${s}`);
      }
    };

    let res: UnitRunResult;
    try {
      const run = opts.makeRunner({ cwd: wt.path, model, signal, activity })(unit, ctx);
      const aborted = new Promise<UnitRunResult>((resolve) => {
        const done = (): void => resolve(failure("stopped by the Manager"));
        if (signal.aborted) done();
        else signal.addEventListener("abort", done, { once: true });
      });
      res = await Promise.race([run, aborted]);
    } catch (err) {
      res = failure(err instanceof Error ? err.message : String(err));
    }

    try {
      if (res.parkedGates && res.parkedGates.length > 0) {
        for (const g of res.parkedGates) post(`${tag} question: ${g.question} (blocks ${g.blocks})`);
        monitor.setState(unit.num, "parked", res.parkedGates[0].question);
      }
      // Keep the work on the branch in every case; only a finished scope is merged.
      worktrees.commitAll(unit.num, `autopilot: SCOPE-${unit.num} ${res.ok ? "work" : "work in progress"}`);
      if (!res.ok) {
        post(`${tag} ${res.parkedGates?.length ? "parked" : "blocked"}: ${res.error ?? "stopped"}. Branch ${wt.branch} kept.`);
        return res;
      }
      const merged = worktrees.merge(unit.num);
      if (merged.status === "conflict") {
        const files = merged.files.join(", ");
        post(`${tag} merge conflict in ${files}. Parked; not resolved. Branch ${wt.branch} kept.`);
        const gate: ParkedGate = { project: opts.project, scope: unit.num, question: `Merge conflict in ${files}. Resolve by hand, then merge ${wt.branch}.`, blocks: `${tag} merge` };
        return { ok: false, parkedGates: [gate], error: `merge conflict: ${files}` };
      }
      if (merged.status === "failed") {
        post(`${tag} merge failed: ${merged.error}. Branch ${wt.branch} kept.`);
        return failure(`merge failed: ${merged.error}`);
      }
      post(`${tag} finished${merged.status === "nothing" ? " (no changes)" : " and merged"}.`);
      return res;
    } finally {
      worktrees.remove(unit.num);
      monitor.end(unit.num);
    }
  };
}
// [SCOPE 159 / T026] END
