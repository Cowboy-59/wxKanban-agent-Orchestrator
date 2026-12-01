/**
 * SPEC-159 T026c (FR-100) — runPipeline runs up to NN scopes at once, in devplan order, gated on
 * dependencies. agents 1 matches the old one-at-a-time order.
 */
import { describe, expect, it } from "vitest";
import { runPipeline, type PipelineUnit, type RunUnitFn } from "../../apps/remote-bridge/src/autopilot-pipeline";

// [SCOPE 159 / T026] BEGIN — concurrent scheduler tests
const unit = (num: string, dependsOn?: string[]): PipelineUnit => ({ num, title: `T${num}`, dependsOn });

/** A runUnit that records start/finish order and how many ran at once; each unit finishes when released. */
function harness(failing: string[] = []) {
  const log: string[] = [];
  let live = 0;
  let peak = 0;
  const gates = new Map<string, () => void>();
  const runUnit: RunUnitFn = (u) =>
    new Promise((resolve) => {
      log.push(`start ${u.num}`);
      live++;
      peak = Math.max(peak, live);
      gates.set(u.num, () => {
        live--;
        log.push(`end ${u.num}`);
        resolve(failing.includes(u.num) ? { ok: false, error: "boom" } : { ok: true });
      });
    });
  const release = async (num: string): Promise<void> => {
    await new Promise((r) => setTimeout(r, 5));
    gates.get(num)?.();
  };
  return { log, runUnit, release, peak: () => peak };
}

describe("FR-100 concurrent scheduler", () => {
  it("runs 2 at a time, in devplan order, and starts the next when one ends", async () => {
    const h = harness();
    const p = runPipeline({ units: [unit("1"), unit("2"), unit("3")], runUnit: h.runUnit, agents: 2 });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.log).toEqual(["start 1", "start 2"]);
    await h.release("1");
    await new Promise((r) => setTimeout(r, 10));
    expect(h.log).toContain("start 3");
    await h.release("2");
    await h.release("3");
    const out = await p;
    expect(out.map((o) => o.scope.num)).toEqual(["1", "2", "3"]);
    expect(out.every((o) => o.status === "done")).toBe(true);
    expect(h.peak()).toBe(2);
  });

  it("agents 1 (and no agents) run one at a time in the old order", async () => {
    for (const agents of [1, undefined]) {
      const h = harness();
      const p = runPipeline({ units: [unit("1"), unit("2")], runUnit: h.runUnit, agents });
      await new Promise((r) => setTimeout(r, 10));
      expect(h.log).toEqual(["start 1"]);
      await h.release("1");
      await new Promise((r) => setTimeout(r, 10));
      await h.release("2");
      await p;
      expect(h.peak()).toBe(1);
    }
  });

  it("holds dependency order: a scope waits until the scope it needs is done", async () => {
    const h = harness();
    const p = runPipeline({ units: [unit("1"), unit("2", ["1"]), unit("3")], runUnit: h.runUnit, agents: 3 });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.log).toEqual(["start 1", "start 3"]); // 2 waits on 1
    await h.release("1");
    await new Promise((r) => setTimeout(r, 10));
    expect(h.log).toContain("start 2");
    await h.release("2");
    await h.release("3");
    await p;
  });

  it("a failed scope leaves unrelated scopes running and marks its dependents waiting, unrun", async () => {
    const h = harness(["1"]);
    const p = runPipeline({ units: [unit("1"), unit("2", ["1"]), unit("3", ["2"]), unit("4")], runUnit: h.runUnit, agents: 2 });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.log).toEqual(["start 1", "start 4"]);
    await h.release("1");
    await h.release("4");
    const out = await p;
    expect(out.map((o) => o.status)).toEqual(["failed", "waiting", "waiting", "done"]);
    expect(h.log.some((l) => l === "start 2" || l === "start 3")).toBe(false);
  });

  it("a dependency outside this run counts as done", async () => {
    const h = harness();
    const p = runPipeline({ units: [unit("5", ["1"])], runUnit: h.runUnit, agents: 2 });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.log).toEqual(["start 5"]);
    await h.release("5");
    expect((await p)[0].status).toBe("done");
  });

  it("an empty run resolves", async () => {
    expect(await runPipeline({ units: [], runUnit: async () => ({ ok: true }) })).toEqual([]);
  });
});
// [SCOPE 159 / T026] END
