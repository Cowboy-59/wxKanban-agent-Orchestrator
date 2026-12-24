// What an unattended worker session is offered: its built-in tools and its skills (SPEC-159 FR-101).
//
// A session's tool list and skill list are part of every model call it makes, so their size is paid
// once per call, not once per session. Measured over 414 worker sessions (16,398 calls): the worker
// called 8 built-in tools and 3 skills, and the lists it never used were about two thirds of the
// 32K tokens its first call sent. Offering only what it calls takes that first call to about 11K.
//
// Both lists are filters on what the model is offered and nothing more. They do not touch
// `settingSources`, so the person's and the project's settings, rules and PreToolUse hooks load and
// run exactly as before (FR-022), and they do not touch `mcpServers`: the board's tools stay.
//
// A project whose worker needs more names it in the environment of the agent process, with no code
// change: WXAI_WORKER_EXTRA_TOOLS and WXAI_WORKER_EXTRA_SKILLS add names (comma separated), and
// WXAI_WORKER_BOOT=full turns the filters off.

// [SCOPE 159 / T027] BEGIN — The tools and skills a worker session is offered (FR-101)
/** The built-in tools a worker session calls. `Agent` is the helper tool; `ToolSearch` loads the board's tools. */
export const WORKER_TOOLS = ["Bash", "Read", "Edit", "Write", "Skill", "Agent", "ToolSearch", "TaskStop"] as const;

/** The skills the unit prompt names (`buildUnitPrompt` in autopilot-unit-runner.ts). */
export const WORKER_SKILLS = ["validateScope", "createSpecs", "implement"] as const;

export const WORKER_BOOT_ENV = "WXAI_WORKER_BOOT";
export const WORKER_EXTRA_TOOLS_ENV = "WXAI_WORKER_EXTRA_TOOLS";
export const WORKER_EXTRA_SKILLS_ENV = "WXAI_WORKER_EXTRA_SKILLS";

export interface WorkerBoot {
  tools?: string[];
  skills?: string[];
}

function names(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
}

function withExtras(base: readonly string[], extra: string[]): string[] {
  return [...new Set([...base, ...extra])];
}

/**
 * The `tools` and `skills` options of a worker's `query()`, to spread into its options.
 * Empty when WXAI_WORKER_BOOT=full: the session then gets every tool and skill, as before.
 */
export function workerBoot(env: Record<string, string | undefined> = process.env): WorkerBoot {
  if ((env[WORKER_BOOT_ENV] ?? "").trim().toLowerCase() === "full") return {};
  return {
    tools: withExtras(WORKER_TOOLS, names(env[WORKER_EXTRA_TOOLS_ENV])),
    skills: withExtras(WORKER_SKILLS, names(env[WORKER_EXTRA_SKILLS_ENV])),
  };
}
// [SCOPE 159 / T027] END
