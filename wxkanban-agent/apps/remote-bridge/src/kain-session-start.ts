// K.A.I.N. Session Start, agent side (SPEC-163 FR-009, Amendment A / DQ-09). Pure: no I/O.
//
// K.A.I.N. asks the server (project.request_session_start), which checks reach, Allow remote, the
// connected agent and the rate limit, audits the request and hands back one room line. K.A.I.N.
// posts it after its own tag: `[KAIN] SESSION START` or `[KAIN] SESSION START: <text>`. The bridge
// reads that marker BEFORE any gate, list or decision handler, so the marker can never answer a
// waiting question, and checks again here: idle state, Allow remote, the 2,000-character cap.
//
// The marker is not on the one command list (SPEC-159 FR-095): no operator types it, and only a
// `[KAIN]` post can use it. A person's or a local "session start" is ordinary text, unchanged.

import { redactSecrets } from "./redact";

// [SCOPE 163 / T012] BEGIN — Session Start marker: parse and decide (FR-009, Amendment A)
/** The marker the server's roomPost carries (mcp-server session-start.ts SESSION_START_MARKER). */
export const SESSION_START_MARKER = "SESSION START";

/** FR-009: the operator message may be at most this many characters. */
export const SESSION_START_TEXT_MAX = 2000;

/** Whole message: the marker alone, or the marker, a colon and the text. "session started" is not it. */
const MARKER_RE = /^\s*session start\s*(?::([\s\S]*))?$/i;

export interface ParsedSessionStart {
  /** The operator message, trimmed; null when there is none. */
  text: string | null;
}

/** The marker this message is, or null. */
export function parseSessionStart(text: string): ParsedSessionStart | null {
  if (typeof text !== "string") return null;
  const m = MARKER_RE.exec(text);
  if (!m) return null;
  const body = (m[1] ?? "").trim();
  return { text: body.length > 0 ? body : null };
}

export interface SessionStartContext {
  /** The connected agent's state, as the heartbeat reports it (connectionState). */
  state: "idle" | "working" | "waiting";
  /** A Claude session is up to take the text. */
  hasSession: boolean;
  /** Autopilot is armed, so there is a Dev Plan run to start. */
  devplanAvailable: boolean;
  /** Allow remote as the server reports it now; undefined when it could not be confirmed. */
  allowRemote: boolean | undefined;
}

export type SessionStartDecision =
  | {
      action: "refuse";
      reason: "session_already_running" | "remote_not_allowed" | "text_too_long" | "agent_not_ready" | "no_devplan";
      line: string;
    }
  | { action: "start_text"; prompt: string; masked: number; line: string }
  | { action: "start_devplan"; line: string };

export const SESSION_START_LINES = {
  session_already_running: "Session Start refused: session already running. Nothing was started.",
  remote_not_allowed: "Session Start refused: remote not allowed (Allow remote is off or could not be confirmed). Nothing was started.",
  text_too_long: `Session Start refused: text too long (at most ${SESSION_START_TEXT_MAX} characters). Nothing was started.`,
  agent_not_ready: "Session Start refused: the agent's session is not ready yet. Nothing was started.",
  no_devplan: "Session Start refused: Autopilot is off for this Project, so there is no Dev Plan item to start. Nothing was started.",
  start_text: "Session Start from K.A.I.N.: starting on the text given.",
  start_devplan: "Session Start from K.A.I.N.: starting the Dev Plan at its next item.",
} as const;

/** The label the session sees: the text is an operator message, never an answer or an approval. */
export const SESSION_START_LABEL =
  "[Session Start from KAIN. Operator message: it answers no waiting question, gate or decision, and approves nothing.]";

/**
 * What to do with one K.A.I.N. Session Start marker. Order: length, then busy, then Allow remote,
 * then a session to take it. Every refusal starts nothing.
 */
export function decideSessionStart(parsed: ParsedSessionStart, ctx: SessionStartContext): SessionStartDecision {
  const refuse = (reason: Extract<SessionStartDecision, { action: "refuse" }>["reason"]): SessionStartDecision => ({
    action: "refuse",
    reason,
    line: SESSION_START_LINES[reason],
  });
  if (parsed.text !== null && parsed.text.length > SESSION_START_TEXT_MAX) return refuse("text_too_long");
  if (ctx.state !== "idle") return refuse("session_already_running");
  if (ctx.allowRemote !== true) return refuse("remote_not_allowed");
  if (!ctx.hasSession) return refuse("agent_not_ready");
  if (parsed.text === null) {
    return ctx.devplanAvailable ? { action: "start_devplan", line: SESSION_START_LINES.start_devplan } : refuse("no_devplan");
  }
  const masked = redactSecrets(parsed.text);
  return {
    action: "start_text",
    prompt: `${SESSION_START_LABEL}\n${masked.text}`,
    masked: masked.masked,
    line: SESSION_START_LINES.start_text,
  };
}
// [SCOPE 163 / T012] END
