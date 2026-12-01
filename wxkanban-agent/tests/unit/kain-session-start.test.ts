/**
 * [SCOPE 163 / T012] K.A.I.N. Session Start, agent side (SPEC-163 FR-009, Amendment A / DQ-09).
 * The pure marker parse and the start-or-refuse decision. DB-free, network-free.
 */
import { describe, expect, it } from "vitest";
import {
  decideSessionStart,
  parseSessionStart,
  SESSION_START_LABEL,
  SESSION_START_LINES,
  SESSION_START_TEXT_MAX,
  type SessionStartContext,
} from "../../apps/remote-bridge/src/kain-session-start";

const READY: SessionStartContext = { state: "idle", hasSession: true, devplanAvailable: true, allowRemote: true };

describe("parseSessionStart", () => {
  it("reads the marker alone and the marker with text", () => {
    expect(parseSessionStart("SESSION START")).toEqual({ text: null });
    expect(parseSessionStart("  session start  ")).toEqual({ text: null });
    expect(parseSessionStart("SESSION START:")).toEqual({ text: null });
    expect(parseSessionStart("SESSION START: fix the login page")).toEqual({ text: "fix the login page" });
    expect(parseSessionStart("Session Start:\nline one\nline two")).toEqual({ text: "line one\nline two" });
  });

  it("anything else is not the marker", () => {
    for (const t of ["session started", "SESSION STARTS", "please SESSION START", "go", "SESSION START now", "", "SESSION"]) {
      expect(parseSessionStart(t)).toBeNull();
    }
  });
});

describe("decideSessionStart", () => {
  it("refuses text over the cap first", () => {
    const d = decideSessionStart({ text: "x".repeat(SESSION_START_TEXT_MAX + 1) }, READY);
    expect(d).toMatchObject({ action: "refuse", reason: "text_too_long" });
    expect(decideSessionStart({ text: "x".repeat(SESSION_START_TEXT_MAX) }, READY).action).toBe("start_text");
  });

  it("refuses when the agent is not idle", () => {
    for (const state of ["working", "waiting"] as const) {
      const d = decideSessionStart({ text: "do it" }, { ...READY, state });
      expect(d).toMatchObject({ action: "refuse", reason: "session_already_running" });
      expect(d.line).toBe(SESSION_START_LINES.session_already_running);
      expect(d.line).toContain("session already running");
    }
  });

  it("refuses unless Allow remote is confirmed on", () => {
    for (const allowRemote of [false, undefined]) {
      const d = decideSessionStart({ text: null }, { ...READY, allowRemote });
      expect(d).toMatchObject({ action: "refuse", reason: "remote_not_allowed" });
      expect(d.line).toContain("remote not allowed");
    }
  });

  it("refuses with no session to take it", () => {
    expect(decideSessionStart({ text: "x" }, { ...READY, hasSession: false })).toMatchObject({ reason: "agent_not_ready" });
  });

  it("no text starts the Dev Plan, or refuses when Autopilot is off", () => {
    expect(decideSessionStart({ text: null }, READY)).toEqual({ action: "start_devplan", line: SESSION_START_LINES.start_devplan });
    expect(decideSessionStart({ text: null }, { ...READY, devplanAvailable: false })).toMatchObject({ reason: "no_devplan" });
  });

  it("text is masked and labelled as an operator message that answers nothing", () => {
    const d = decideSessionStart({ text: "use key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 then go" }, READY);
    expect(d.action).toBe("start_text");
    if (d.action !== "start_text") return;
    expect(d.prompt.startsWith(`${SESSION_START_LABEL}\n`)).toBe(true);
    expect(d.prompt).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789");
    expect(d.masked).toBeGreaterThan(0);
  });

  it("every refusal says nothing was started", () => {
    for (const k of ["session_already_running", "remote_not_allowed", "text_too_long", "agent_not_ready", "no_devplan"] as const) {
      expect(SESSION_START_LINES[k]).toContain("Nothing was started.");
    }
  });
});
