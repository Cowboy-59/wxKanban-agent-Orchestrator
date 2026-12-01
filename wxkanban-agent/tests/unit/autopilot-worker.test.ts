/**
 * SPEC-159 T026d (FR-100) — Workers: a post at each event, a silent Worker shows unhealthy, the Manager
 * can stop one, work is committed and merged at scope end, a conflict parks and posts the files.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { WorktreeService } from "../../apps/remote-bridge/src/autopilot-worktree";
import { WorkerMonitor, createWorkerRunUnit, stageOf, type WorkerRunnerContext } from "../../apps/remote-bridge/src/autopilot-worker";
import type { PipelineUnit, UnitRunResult } from "../../apps/remote-bridge/src/autopilot-pipeline";

// [SCOPE 159 / T026] BEGIN — worker tests
const G = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
const git = (cwd: string, ...a: string[]): string => execFileSync("git", [...G, ...a], { cwd, encoding: "utf-8" }).trim();
const read = (p: string): string => readFileSync(p, "utf-8").split("\r\n").join("\n");

let base: string;
let repo: string;
let svc: WorktreeService;
let posts: string[];
let clock: number;
let monitor: WorkerMonitor;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "wk-"));
  repo = join(base, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  svc = new WorktreeService(repo, { worktreesDir: join(base, "trees") });
  posts = [];
  clock = 0;
  monitor = new WorkerMonitor({ silentAfterMs: 1000, now: () => clock });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const unit = (num: string): PipelineUnit => ({ num, title: `S${num}` });
const gate = async (): Promise<never> => {
  throw new Error("no gate");
};
const make = (body: (ctx: WorkerRunnerContext, u: PipelineUnit) => Promise<UnitRunResult>) =>
  createWorkerRunUnit({
    worktrees: svc,
    monitor,
    post: (t) => posts.push(t),
    makeRunner: (ctx) => (u) => body(ctx, u),
    modelFor: () => "claude-sonnet-5-5",
    project: "p",
  });

describe("FR-100 Workers", () => {
  it("posts at start, each stage change, and finish; commits and merges the work", async () => {
    const run = make(async (ctx, u) => {
      ctx.activity("validateScope");
      ctx.activity("validateScope"); // same stage: no second post
      ctx.activity("createSpecs");
      ctx.activity("implement");
      writeFileSync(join(ctx.cwd, "a.txt"), `done ${u.num}\n`);
      return { ok: true };
    });
    const res = await run(unit("154"), { resolveGate: gate });
    expect(res.ok).toBe(true);
    expect(posts).toEqual([
      expect.stringMatching(/^SCOPE-154 Worker started in .* on claude-sonnet-5-5\.$/),
      "SCOPE-154 → validateScope",
      "SCOPE-154 → createSpecs",
      "SCOPE-154 → implement",
      "SCOPE-154 finished and merged.",
    ]);
    expect(read(join(repo, "a.txt"))).toBe("done 154\n");
    expect(svc.openScopes).toEqual([]);
    expect(monitor.rows()).toEqual([]);
  });

  it("a Worker that changes nothing finishes with no merge", async () => {
    const res = await make(async () => ({ ok: true }))(unit("1"), { resolveGate: gate });
    expect(res.ok).toBe(true);
    expect(posts[posts.length - 1]).toBe("SCOPE-1 finished (no changes).");
  });

  it("posts a question when parked, and a block when failed; keeps the branch and the work", async () => {
    const parked = make(async (ctx) => {
      writeFileSync(join(ctx.cwd, "a.txt"), "wip\n");
      return { ok: false, parkedGates: [{ project: "p", scope: "2", question: "Which db?", blocks: "T003" }], error: "parked" };
    });
    const r = await parked(unit("2"), { resolveGate: gate });
    expect(r.ok).toBe(false);
    expect(posts).toContain("SCOPE-2 question: Which db? (blocks T003)");
    expect(git(repo, "branch", "--list", "autopilot/scope-2")).toContain("autopilot/scope-2");
    expect(git(repo, "show", "autopilot/scope-2:a.txt")).toBe("wip");
    expect(read(join(repo, "a.txt"))).toBe("one\n"); // not merged

    const failed = await make(async () => ({ ok: false, error: "boom" }))(unit("3"), { resolveGate: gate });
    expect(failed.ok).toBe(false);
    expect(posts[posts.length - 1]).toMatch(/^SCOPE-3 blocked: boom\./);
  });

  it("a silent Worker shows unhealthy on the panel; a speaking one does not", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const run = make(async (ctx) => {
      ctx.activity();
      await hold;
      return { ok: true };
    });
    const p = run(unit("5"), { resolveGate: gate });
    await new Promise((r) => setTimeout(r, 20));
    expect(monitor.unhealthy()).toEqual([]);
    clock = 1500;
    expect(monitor.unhealthy()).toEqual(["5"]);
    const row = monitor.rows()[0];
    expect(row.agent).toMatch(/SILENT, unhealthy/);
    expect(row.worktree).toContain("scope-5");
    expect(row.state).toBe("running");
    monitor.touch("5");
    expect(monitor.unhealthy()).toEqual([]);
    release();
    await p;
  });

  it("the Manager can stop a Worker: the run ends blocked and the branch is kept", async () => {
    const run = make(async (ctx) => {
      writeFileSync(join(ctx.cwd, "a.txt"), "half\n");
      return new Promise<UnitRunResult>(() => {}); // never ends by itself
    });
    const p = run(unit("6"), { resolveGate: gate });
    await new Promise((r) => setTimeout(r, 20));
    expect(monitor.stop("6")).toBe(true);
    expect(monitor.stop("6")).toBe(false);
    const res = await p;
    expect(res).toMatchObject({ ok: false, error: "stopped by the Manager" });
    expect(posts[posts.length - 1]).toMatch(/^SCOPE-6 blocked: stopped by the Manager\./);
    expect(svc.openScopes).toEqual([]);
    expect(git(repo, "show", "autopilot/scope-6:a.txt")).toBe("half");
  });

  it("a merge conflict parks the scope and posts the file; main is left clean", async () => {
    // The Worker's tree is cut from the old HEAD; main moves while the Worker runs.
    const wtGate = make(async (ctx) => {
      writeFileSync(join(repo, "a.txt"), "main moved\n");
      git(repo, "add", "a.txt");
      git(repo, "commit", "-q", "-m", "main edit");
      writeFileSync(join(ctx.cwd, "a.txt"), "worker edit\n");
      return { ok: true };
    });
    const res = await wtGate(unit("7"), { resolveGate: gate });
    expect(res.ok).toBe(false);
    expect(res.parkedGates?.[0]).toMatchObject({ scope: "7", blocks: "SCOPE-7 merge" });
    expect(res.parkedGates?.[0].question).toContain("a.txt");
    expect(posts[posts.length - 1]).toMatch(/^SCOPE-7 merge conflict in a\.txt\. Parked; not resolved/);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(read(join(repo, "a.txt"))).toBe("main moved\n");
    expect(existsSync(join(base, "trees", "scope-7"))).toBe(false);
  });

  it("a scope that cannot get a worktree fails and says so", async () => {
    svc.create("8"); // already open
    const res = await make(async () => ({ ok: true }))(unit("8"), { resolveGate: gate });
    expect(res.ok).toBe(false);
    expect(posts[0]).toMatch(/^SCOPE-8 Worker could not start/);
  });

  it("stageOf reads a Skill call to a pipeline step, and nothing else", () => {
    const skill = (s: string) => ({ type: "assistant", message: { content: [{ type: "tool_use", name: "Skill", input: { skill: s } }] } });
    expect(stageOf(skill("implement"))).toBe("implement");
    expect(stageOf(skill("wxkanban:createSpecs"))).toBe("createSpecs");
    expect(stageOf(skill("dbpush"))).toBeNull();
    expect(stageOf({ type: "user" })).toBeNull();
    expect(stageOf(null)).toBeNull();
  });
});
// [SCOPE 159 / T026] END
