/**
 * SPEC-159 Amendment A, T022 (FR-095) — the one command list. Every command resolves by its name
 * and its aliases, in any casing, with a trailing "." or "!" and loose whitespace. Anything that
 * is not the whole command resolves to nothing. Pure: no I/O.
 */
import { describe, expect, it } from "vitest";
import {
  COMMANDS,
  MAX_COMMAND_CHARS,
  formatCommandList,
  DEFAULT_AGENTS,
  normalizeCommandText,
  parseAgents,
  resolveCommand,
} from "../../apps/remote-bridge/src/command-set";
import { agentsLine } from "../../apps/remote-bridge/src/autopilot-startup";
import { isListAnswer } from "../../apps/remote-bridge/src/inbound";

// [SCOPE 159 / T022] BEGIN — every command resolves; nothing else does (FR-095)
// MODIFIED-BY: [SCOPE 165 / T019] — the four Session Line commands (summary, current work, session, help) and the "text" argument
/** How the words are typed: "skip" needs its number; "session" needs its text. */
const typed = (w: string, argument?: "num" | "debug" | "agents" | "text"): string =>
  argument === "num" ? `${w} 3` : argument === "text" ? `${w} fix the login test` : w;

describe("FR-095 the one command list resolves every command", () => {
  it("holds the commands the room and the session share", () => {
    expect(COMMANDS.map((c) => c.name)).toEqual([
      "status",
      "autopilot",
      "go",
      "no",
      "skip",
      "stop",
      "continue",
      "pause",
      "resume",
      "verbose",
      "concise",
      "push",
      "transfer to agent",
      "triage",
      "cancel remote",
      "summary",
      "current work",
      "session",
      "help",
    ]);
  });

  it("every name and every alias resolves to its own entry", () => {
    for (const c of COMMANDS) {
      for (const w of [c.name, ...c.aliases]) {
        expect(resolveCommand(typed(w, c.argument))?.name).toBe(c.name);
      }
    }
  });

  it("casing, a trailing . or ! and loose whitespace do not matter", () => {
    for (const c of COMMANDS) {
      const w = typed(c.name, c.argument);
      for (const variant of [w.toUpperCase(), `  ${w}  `, `${w}.`, `${w}!`, `${w}!!`, w.replace(/ /g, "   ")]) {
        expect(resolveCommand(variant)?.name).toBe(c.name);
      }
    }
    expect(resolveCommand("Transfer To Agent")?.name).toBe("transfer to agent");
    expect(resolveCommand("RUN DEVPLAN")?.name).toBe("autopilot");
    expect(resolveCommand("STOP.")?.name).toBe("stop");
  });

  it("go takes an optional debug; skip needs a number", () => {
    expect(resolveCommand("go debug")?.name).toBe("go");
    expect(resolveCommand("GO DEBUG")?.name).toBe("go");
    expect(resolveCommand("go now")).toBeNull();
    expect(resolveCommand("skip")).toBeNull();
    expect(resolveCommand("skip x")).toBeNull();
    expect(resolveCommand("skip 12")?.name).toBe("skip");
  });

  it("text that is not the whole command resolves to nothing", () => {
    for (const t of ["", "   ", "frobnicate", "please stop", "stop now", "status?", "CONFIRMED", "yes", "pushed", "go go"]) {
      expect(resolveCommand(t)).toBeNull();
    }
    expect(resolveCommand(`stop${" ".repeat(MAX_COMMAND_CHARS)}`)).toBeNull();
  });

  it("normalizes the way the lane hands text on", () => {
    expect(normalizeCommandText("  Skip   3!  ")).toBe("skip 3");
  });

  it("the devplan list's answers are the list's answer commands", () => {
    for (const c of COMMANDS) {
      expect(isListAnswer(typed(c.name, c.argument))).toBe(c.kind === "answer");
    }
  });

  it("--list prints one line per command, starting with its usage", () => {
    const lines = formatCommandList();
    expect(lines).toHaveLength(COMMANDS.length);
    expect(lines[0].startsWith("status — ")).toBe(true);
    expect(lines.some((l) => l.startsWith("autopilot [--agents NN] (also: run devplan) — "))).toBe(true);
    expect(lines.some((l) => l.startsWith("skip <num> — "))).toBe(true);
    expect(lines.some((l) => l.startsWith("go [debug] — "))).toBe(true);
    expect(lines.find((l) => l.startsWith("cancel remote"))?.endsWith("[room only]")).toBe(true);
  });
});
// [SCOPE 159 / T022] END

// [SCOPE 159 / T026a] BEGIN — "autopilot --agents NN": the word, the default and the bad values (FR-100)
describe("FR-100 autopilot --agents NN", () => {
  it("defaults to 2 with no flag", () => {
    expect(DEFAULT_AGENTS).toBe(2);
    expect(parseAgents("autopilot")).toBe(2);
    expect(parseAgents("run devplan")).toBe(2);
  });

  it("reads the count, in any casing, through the alias too", () => {
    expect(parseAgents("autopilot --agents 5")).toBe(5);
    expect(parseAgents("Autopilot --AGENTS 12.")).toBe(12);
    expect(parseAgents("run devplan --agents 3")).toBe(3);
    expect(resolveCommand("autopilot --agents 5")?.name).toBe("autopilot");
    expect(parseAgents("autopilot --agents 100")).toBe(100); // no cap
  });

  it.each(["autopilot --agents 0", "autopilot --agents -1", "autopilot --agents x", "autopilot --agents 2.5", "autopilot --agents", "autopilot --agents 2 3"])(
    "%s is not a command",
    (bad) => {
      expect(parseAgents(bad)).toBeNull();
      expect(resolveCommand(bad)).toBeNull();
    },
  );

  it("the flag belongs to autopilot only", () => {
    expect(parseAgents("go --agents 2")).toBeNull();
    expect(resolveCommand("go --agents 2")).toBeNull();
    expect(parseAgents("status")).toBeNull();
  });
});

describe("FR-100 the startup list names the agent count", () => {
  it("states the count, and reduces it to the scopes left", () => {
    expect(agentsLine(2, 5)).toContain("Agents: 2.");
    expect(agentsLine(5, 3)).toContain("Agents: 3 (5 asked for, reduced to the 3 scopes left)");
    expect(agentsLine(4, 1)).toContain("reduced to the 1 scope left");
    expect(agentsLine(2, 5)).toContain("one at a time until parallel runs are built");
  });
});
// [SCOPE 159 / T026a] END
