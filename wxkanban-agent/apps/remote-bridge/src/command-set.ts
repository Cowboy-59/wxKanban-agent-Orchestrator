// The one command list (SPEC-159 Amendment A, FR-095). Every command works in the local Claude
// session and in the project room, with the same word and the same result. Both places read THIS
// list: the room's control-word switch (bridge.ts handleControl), the devplan list's answer check
// (inbound.ts isListAnswer), the local command lane (command-lane.ts) and the session's writer
// (bin/agent-command.mjs, which prints the list with --list). A command added here works in both
// places with no second edit. Pure: no I/O.

// [SCOPE 159 / T022] BEGIN — The one command list and its resolver (FR-095)
// MODIFIED-BY: [SCOPE 159 / T026a] — "autopilot [--agents NN]": the flag resolves, parseAgents reads the count, bad values are not a command (FR-100)
// MODIFIED-BY: [SCOPE 159 / T024] — "autopilot" is wired: the word and its alias "run devplan" start the list; the wiredLater field is gone (FR-097)
// MODIFIED-BY: [SCOPE 165 / T003] — summary, current work, session <text>, help (/help); the "session" kind and the "in-session" route; sessionText (FR-001, FR-002, FR-004, FR-012)

/**
 * answer: settles a waiting devplan list. control: a room control word. devplan: the Autopilot list.
 * handoff: the transfer. session: a Session Instruction for the Developer Session (SPEC-165 FR-004).
 */
export type CommandKind = "answer" | "control" | "devplan" | "handoff" | "session";

/**
 * What the local session does with it:
 *   lane          — sent down the command lane to the running Project Agent (bin/agent-command.mjs);
 *   push-rule     — stays with the local session's own git push rule; never sent down the lane;
 *   transfer-rule — the existing transfer rule (_wxAI/rules/transfer.md), not re-implemented here;
 *   room-only     — typed in the room only;
 *   in-session    — typed locally you are already in the session: nothing is written (SPEC-165 FR-004).
 */
export type LocalRoute = "lane" | "push-rule" | "transfer-rule" | "room-only" | "in-session";

interface CommandSpec {
  /** Canonical word, lower case. */
  readonly name: string;
  /** Other words that mean the same command, lower case. */
  readonly aliases: readonly string[];
  readonly kind: CommandKind;
  /** One line, shown by `agent-command.mjs --list`. */
  readonly description: string;
  readonly local: LocalRoute;
  /**
   * "num": the words must be followed by a number (skip 3). "debug": an optional trailing "debug" (go debug).
   * "text": free text follows the word, any length, casing kept (session <text>, SPEC-165).
   */
  readonly argument?: "num" | "debug" | "agents" | "text";
}

const ENTRIES = [
  // T023 replaces what "status" says, from one builder for both places.
  { name: "status", aliases: [], kind: "control", local: "lane", description: "One summary of the agent's state and outstanding work." },
  // instruction-intake.ts isRunDevplan resolves through this entry: every word on it starts the list.
  { name: "autopilot", aliases: ["run devplan"], kind: "devplan", local: "lane", argument: "agents", description: "List the devplan items and wait; go starts the run. --agents NN: how many scopes run at once (default 2)." },
  { name: "go", aliases: [], kind: "answer", local: "lane", argument: "debug", description: "Start the waiting devplan list (go debug: with the debug feed)." },
  { name: "no", aliases: [], kind: "answer", local: "lane", description: "Cancel the waiting devplan list." },
  { name: "skip", aliases: [], kind: "answer", local: "lane", argument: "num", description: "skip <num>: drop one scope from the waiting list." },
  { name: "stop", aliases: [], kind: "control", local: "lane", description: "Interrupt the agent's current turn." },
  { name: "continue", aliases: [], kind: "control", local: "lane", description: "Carry on after a stop." },
  { name: "pause", aliases: [], kind: "control", local: "lane", description: "Pause a running Autopilot run." },
  { name: "resume", aliases: [], kind: "control", local: "lane", description: "Resume a paused Autopilot run." },
  { name: "verbose", aliases: [], kind: "control", local: "lane", description: "Stream the agent's output as it types." },
  { name: "concise", aliases: [], kind: "control", local: "lane", description: "Summarised output only." },
  {
    name: "push",
    aliases: [],
    kind: "control",
    local: "push-rule",
    description: "Room: pre-push review, then push on CONFIRMED from a person. Local: the session's own git push rule.",
  },
  { name: "transfer to agent", aliases: [], kind: "handoff", local: "transfer-rule", description: "Hand the session's state to the Project Agent (the transfer rule)." },
  { name: "triage", aliases: [], kind: "control", local: "lane", description: "Run feedback triage (feedback-sink project only)." },
  { name: "cancel remote", aliases: [], kind: "control", local: "room-only", description: "End remote mode (room only)." },
  // SPEC-165: answered from the Developer Session's state; locally from disk, agent up or down.
  { name: "summary", aliases: [], kind: "control", local: "lane", description: "The Developer Session's rolling summary." },
  { name: "current work", aliases: [], kind: "control", local: "lane", description: "The Developer Session's last entry, its time, and open blockers." },
  {
    name: "session",
    aliases: [],
    kind: "session",
    local: "in-session",
    argument: "text",
    description: "Room: send <text> to the open Developer Session as work; its reply posts back here. It never pushes.",
  },
  { name: "help", aliases: ["/help"], kind: "control", local: "lane", description: "This list, and whether Allow remote is on." },
] as const satisfies readonly CommandSpec[];

/** Every canonical command name. */
export type CommandName = (typeof ENTRIES)[number]["name"];

export interface CommandEntry extends CommandSpec {
  readonly name: CommandName;
}

/** THE list. Read by the room, the lane and the local writer; nothing else holds a copy. */
export const COMMANDS: readonly CommandEntry[] = Object.freeze(ENTRIES.map((e) => Object.freeze({ ...e })));

/** Longer than any command with its argument; anything longer is never a command. */
export const MAX_COMMAND_CHARS = 200;

/** Whole message, any casing, one optional run of trailing "." or "!", inner whitespace collapsed. */
export function normalizeCommandText(text: string): string {
  return text.trim().replace(/[.!]+$/, "").replace(/\s+/g, " ").toLowerCase();
}

/** The listed command this whole message is, or null. "skip" needs a number; "go debug" is go. */
export function resolveCommand(text: string): CommandEntry | null {
  if (typeof text !== "string") return null;
  // SPEC-165 FR-004: "session" carries free text of any length; it is matched before the length cap.
  if (SESSION_PREFIX.test(text)) return COMMANDS.find((c) => c.argument === "text") ?? null;
  if (text.length > MAX_COMMAND_CHARS) return null;
  const t = normalizeCommandText(text);
  if (!t) return null;
  for (const c of COMMANDS) {
    if (c.argument === "text") continue;
    for (const w of [c.name, ...c.aliases]) {
      if (c.argument === "agents") {
        if (t === w || (t.startsWith(`${w} `) && AGENTS_FLAG.test(t.slice(w.length + 1)) && Number(t.slice(w.length + 10)) >= 1)) return c;
        continue;
      }
      if (c.argument === "num") {
        if (t.startsWith(`${w} `) && /^\d+$/.test(t.slice(w.length + 1))) return c;
        continue;
      }
      if (t === w) return c;
      if (c.argument === "debug" && t === `${w} debug`) return c;
    }
  }
  return null;
}

const AGENTS_FLAG = /^--agents (?:\d+)$/;

/** The "session" word alone, or followed by whitespace and text. "sessions" or "session:" is not it. */
const SESSION_PREFIX = /^\s*session(?:\s|$)/i;

/**
 * The text after the "session" word, trimmed, casing and inner line breaks kept (SPEC-165 FR-004);
 * "" for a bare "session"; null when the message is not a session command. Pure.
 */
export function sessionText(text: string): string | null {
  if (typeof text !== "string" || !SESSION_PREFIX.test(text)) return null;
  return text.replace(SESSION_PREFIX, "").trim();
}

/** The default number of scopes "autopilot" works at once (FR-100). */
export const DEFAULT_AGENTS = 2;

/**
 * The Worker count an "autopilot" command asks for (FR-100): DEFAULT_AGENTS with no flag, the number
 * after "--agents", or null when the text is not an autopilot command or the number is under 1.
 * There is no upper cap. 07 reads as 7. Pure.
 */
export function parseAgents(text: string): number | null {
  const entry = resolveCommand(text);
  if (entry?.name !== "autopilot") return null;
  const m = /--agents (\d+)$/.exec(normalizeCommandText(text));
  if (!m) return DEFAULT_AGENTS;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/** How the words are typed, for the list: "skip <num>", "go [debug]". */
function usageOf(c: CommandEntry): string {
  if (c.argument === "num") return `${c.name} <num>`;
  if (c.argument === "debug") return `${c.name} [debug]`;
  if (c.argument === "agents") return `${c.name} [--agents NN]`;
  if (c.argument === "text") return `${c.name} <text>`;
  return c.name;
}

const ROUTE_NOTE: Record<LocalRoute, string> = {
  lane: "",
  "push-rule": " [local: your own push rule]",
  "transfer-rule": " [local: the transfer rule]",
  "room-only": " [room only]",
  "in-session": " [room; locally you are in the session]",
};

/** The list as `agent-command.mjs --list` prints it: one line per command. */
export function formatCommandList(): string[] {
  return COMMANDS.map((c) => {
    const also = c.aliases.length > 0 ? ` (also: ${c.aliases.join(", ")})` : "";
    return `${usageOf(c)}${also} — ${c.description}${ROUTE_NOTE[c.local]}`;
  });
}
// [SCOPE 159 / T022] END
