/**
 * [SCOPE 159 / T027] What a worker session is offered (SPEC-159 FR-101): the tools and skills it calls,
 * more by environment, everything with the switch off.
 */
import { describe, expect, it } from "vitest";
import { WORKER_SKILLS, WORKER_TOOLS, workerBoot } from "../../apps/remote-bridge/src/worker-boot";

describe("worker boot", () => {
  it("offers the tools and skills a worker calls", () => {
    expect(workerBoot({})).toEqual({ tools: [...WORKER_TOOLS], skills: [...WORKER_SKILLS] });
  });

  it("keeps the tools the unit prompt depends on", () => {
    // The prompt says "Use the Skill tool"; the worker writes its result file and runs builds.
    for (const tool of ["Skill", "Bash", "Write"]) expect(WORKER_TOOLS).toContain(tool);
    for (const skill of ["validateScope", "createSpecs", "implement"]) expect(WORKER_SKILLS).toContain(skill);
  });

  it("adds the names a project asks for, once each", () => {
    const boot = workerBoot({ WXAI_WORKER_EXTRA_TOOLS: " Grep, Glob ,Bash,", WXAI_WORKER_EXTRA_SKILLS: "cwConversion" });
    expect(boot.tools).toEqual([...WORKER_TOOLS, "Grep", "Glob"]);
    expect(boot.skills).toEqual([...WORKER_SKILLS, "cwConversion"]);
  });

  it("offers everything when the switch says full", () => {
    expect(workerBoot({ WXAI_WORKER_BOOT: "full", WXAI_WORKER_EXTRA_TOOLS: "Grep" })).toEqual({});
    expect(workerBoot({ WXAI_WORKER_BOOT: " FULL " })).toEqual({});
  });
});
