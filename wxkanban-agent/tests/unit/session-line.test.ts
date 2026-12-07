/**
 * SPEC-165 (SCOPE-165) T019 — the Room Session Line, Project Agent side: the Session Inbox files,
 * the hold-and-expire sweep, the outbox drain, the room commands (summary, current work, help,
 * session) with the Allow remote gate and audit, the local lane answers, and the heartbeat's
 * sessionState fallback. Temp folders and fakes only: no network, no database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { formatCommandList, resolveCommand, sessionText } from "../../apps/remote-bridge/src/command-set";
import { AGENT_COMMAND_EXIT, runAgentCommand } from "../../apps/remote-bridge/src/command-lane";
import {
  HOLD_MS,
  NO_SESSION_LINE,
  PUSH_NEEDS_LINE,
  SESSION_CLAIM_REL,
  SESSION_OUTBOX_REL,
  SESSION_STATE_REL,
  SESSION_WATCHER_REL,
  drainOutbox,
  formatReply,
  heartbeatSessionState,
  listInstructions,
  readInstruction,
  sessionOpen,
  sweepInbox,
  writeInstruction,
} from "../../apps/remote-bridge/src/session-inbox";
import {
  AllowRemoteGate,
  CURRENT_WORK_SHARING_OFF,
  REFUSED_ALLOW_REMOTE_LINE,
  SENT_TO_SESSION_LINE,
  SESSION_NEEDS_SENDER_LINE,
  SESSION_NEEDS_TEXT_LINE,
  SUMMARY_NONE,
  SUMMARY_SHARING_OFF,
  SessionLine,
  currentWorkLines,
  helpLines,
  summaryLines,
  writeSummarySnapshot,
  type SessionAuditBody,
} from "../../apps/remote-bridge/src/session-line";
import { ConnectionRecord } from "../../apps/remote-bridge/src/connection-record";
import type { SessionSummaryState } from "../../apps/remote-bridge/src/session-summary";

// [SCOPE 165 / T019] BEGIN — Room Session Line agent-side tests (FR-001 – FR-012, SC-3 – SC-9)
const SENDER = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const SECRET = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const SUMMARY: SessionSummaryState = {
  summary: "Built the session line; tests next.",
  lastEntry: "Wrote session-line.ts",
  blockers: ["T007 waits on the owner"],
  summaryAt: "2026-12-06T10:15:00.000Z",
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spec165-line-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const writeState = (state: "idle" | "working", sessionId = "sess-1", origin = "local"): void => {
  mkdirSync(join(root, ".wxai"), { recursive: true });
  writeFileSync(join(root, SESSION_STATE_REL), JSON.stringify({ state, origin, sessionId, at: new Date().toISOString() }));
};
const writeClaim = (sessionId: string): void => {
  mkdirSync(join(root, ".wxai", "session-inbox"), { recursive: true });
  writeFileSync(join(root, SESSION_CLAIM_REL), `${sessionId}\n`);
};

describe("FR-004 the session command", () => {
  it("resolves with any text, casing kept, and the word alone; near-misses do not", () => {
    expect(resolveCommand("session fix the login test")?.name).toBe("session");
    expect(resolveCommand("Session  Fix It")?.name).toBe("session");
    expect(resolveCommand("session")?.name).toBe("session");
    expect(resolveCommand(`session ${"x".repeat(5000)}`)?.name).toBe("session"); // free text passes the length cap
    for (const t of ["sessions now", "session:", "my session", "summary please"]) expect(resolveCommand(t)?.name).not.toBe("session");
    expect(sessionText("Session  Fix It\nline two ")).toBe("Fix It\nline two");
    expect(sessionText("session")).toBe("");
    expect(sessionText("summary")).toBeNull();
  });

  it("summary, current work and help (also /help) are commands", () => {
    expect(resolveCommand("Summary.")?.name).toBe("summary");
    expect(resolveCommand("current   work")?.name).toBe("current work");
    expect(resolveCommand("/help")?.name).toBe("help");
  });
});

describe("FR-004, FR-009 the Session Inbox", () => {
  it("writes one strict, masked, capped instruction atomically; a plain sort is oldest first", () => {
    const a = writeInstruction(root, { text: `deploy with ${SECRET}`, senderUserId: SENDER, senderName: "Andy" }, new Date(1_000_000));
    writeInstruction(root, { text: "y".repeat(5000), senderUserId: SENDER, senderName: "Andy" }, new Date(2_000_000));
    const files = listInstructions(root);
    expect(files.map((f) => f.createdMs)).toEqual([1_000_000, 2_000_000]);
    expect(readdirSync(join(root, ".wxai", "session-inbox")).some((n) => n.endsWith(".tmp"))).toBe(false);
    const first = readInstruction(files[0].path);
    expect(first?.id).toBe(a.id);
    expect(first?.text).not.toContain(SECRET);
    expect(readInstruction(files[1].path)?.text.length).toBe(4000);
  });

  it("a file with an extra field or a bad shape is rejected", () => {
    const i = writeInstruction(root, { text: "run the tests", senderUserId: SENDER, senderName: "Andy" });
    const path = listInstructions(root)[0].path;
    writeFileSync(path, JSON.stringify({ ...i, extra: "x" }));
    expect(readInstruction(path)).toBeNull();
    writeFileSync(path, "{not json");
    expect(readInstruction(path)).toBeNull();
  });

  it("the sweep deletes what is over 4 hours old, once, and malformed files unrun", () => {
    const t0 = new Date("2026-12-06T08:00:00.000Z");
    writeInstruction(root, { text: "old one", senderUserId: SENDER, senderName: "Andy" }, t0);
    writeInstruction(root, { text: "new one", senderUserId: SENDER, senderName: "Andy" }, new Date(t0.getTime() + HOLD_MS));
    writeFileSync(join(root, ".wxai", "session-inbox", `${String(t0.getTime() + 5).padStart(13, "0")}-0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c.json`), "junk");
    const expired: string[] = [];
    const malformed: string[] = [];
    const handlers = { onExpired: (i: { text: string }) => expired.push(i.text), onMalformed: (n: string) => malformed.push(n) };
    sweepInbox(root, new Date(t0.getTime() + HOLD_MS + 1), handlers);
    sweepInbox(root, new Date(t0.getTime() + HOLD_MS + 2), handlers);
    expect(expired).toEqual(["old one"]);
    expect(malformed).toHaveLength(1);
    expect(listInstructions(root)).toHaveLength(1);
  });

  it("a session is open when the claimed session works or its watcher lives", () => {
    expect(sessionOpen(root)).toBe(false);
    writeClaim("sess-1");
    writeState("idle");
    expect(sessionOpen(root, () => true)).toBe(false);
    writeState("working");
    expect(sessionOpen(root, () => true)).toBe(true);
    writeState("idle");
    writeFileSync(join(root, SESSION_WATCHER_REL), JSON.stringify({ pid: 4242, sessionId: "sess-1" }));
    expect(sessionOpen(root, (pid) => pid === 4242)).toBe(true);
    expect(sessionOpen(root, () => false)).toBe(false);
  });
});

describe("FR-008 the Session Outbox", () => {
  it("drains oldest first, each record once; malformed files are dropped", () => {
    const dir = join(root, SESSION_OUTBOX_REL);
    mkdirSync(dir, { recursive: true });
    const base = { instructionId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", senderUserId: SENDER, senderName: "Andy", at: "2026-12-06T10:00:00Z" };
    writeFileSync(join(dir, "0000000000001-a.json"), JSON.stringify({ kind: "delivered", ...base, sessionId: "sess-1" }));
    writeFileSync(join(dir, "0000000000002-b.json"), JSON.stringify({ kind: "reply", ...base, head: "run it", text: "done" }));
    writeFileSync(join(dir, "0000000000003-c.json"), JSON.stringify({ kind: "reply", ...base, head: "x", text: "y", extra: 1 }));
    const kinds: string[] = [];
    const bad: string[] = [];
    drainOutbox(root, { onRecord: (r) => kinds.push(r.kind), onMalformed: (n) => bad.push(n) });
    drainOutbox(root, { onRecord: (r) => kinds.push(r.kind), onMalformed: (n) => bad.push(n) });
    expect(kinds).toEqual(["delivered", "reply"]);
    expect(bad).toEqual(["0000000000003-c.json"]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a reply is tagged, masked a second time, capped at 2,000, and notes a refused push", () => {
    const text = formatReply({
      kind: "reply",
      instructionId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
      senderUserId: SENDER,
      senderName: "Andy",
      head: "fix the build",
      text: `${SECRET} ${"z".repeat(3000)}`,
      pushRefused: true,
      at: "2026-12-06T10:00:00Z",
    });
    const [tag, body, last] = text.split("\n");
    expect(tag).toBe("↳ re: Andy — fix the build");
    expect(body).not.toContain(SECRET);
    expect(body.length).toBe(2000);
    expect(last).toBe(PUSH_NEEDS_LINE);
  });
});

describe("FR-001, FR-002 summary and current work", () => {
  it("answer from the state, masked, or say why there is nothing", () => {
    const state = { state: "working" as const, origin: "local", at: "x" };
    expect(summaryLines({ sharing: false, summary: SUMMARY, state })).toEqual([SUMMARY_SHARING_OFF]);
    expect(summaryLines({ sharing: true, summary: null, state })).toEqual([SUMMARY_NONE]);
    expect(summaryLines({ sharing: true, summary: { ...SUMMARY, summary: `key ${SECRET}` }, state })[0]).not.toContain(SECRET);
    expect(currentWorkLines({ sharing: true, summary: SUMMARY, state })).toEqual([
      "Session working — last entry 2026-12-06 10:15 UTC: Wrote session-line.ts",
      "Open blockers: T007 waits on the owner",
    ]);
    expect(currentWorkLines({ sharing: true, summary: null, state: null })).toEqual(["Session idle — no entry yet", "Open blockers: none"]);
    expect(currentWorkLines({ sharing: false, summary: SUMMARY, state })).toEqual([CURRENT_WORK_SHARING_OFF]);
  });

  it("the heartbeat reads the state file; nothing when it is missing", () => {
    expect(heartbeatSessionState(root)).toBeUndefined();
    writeState("working");
    expect(heartbeatSessionState(root)).toBe("working");
  });
});

describe("FR-012 help is the one list (SC-9)", () => {
  it("locally equals --list; in the room it adds one Allow remote line", () => {
    expect(helpLines()).toEqual(formatCommandList());
    const room = helpLines(false, true);
    expect(room.slice(0, -1)).toEqual(formatCommandList());
    expect(room[room.length - 1]).toBe("Allow remote is off.");
    for (const name of ["summary", "current work", "session <text>", "help"]) expect(room.some((l) => l.startsWith(`${name} `))).toBe(true);
  });
});

describe("local lane answers (FR-001, FR-002, FR-012)", () => {
  it("help, summary and current work answer from disk with no agent running; session is for the room", () => {
    writeSummarySnapshot(root, SUMMARY);
    writeState("idle");
    vi.stubEnv("WXKANBAN_SHARE_STATUS", "1");
    const deps = { repoRoot: root, pidAlive: () => false };
    expect(runAgentCommand(["help"], deps)).toEqual({ code: AGENT_COMMAND_EXIT.sent, lines: formatCommandList() });
    expect(runAgentCommand(["summary"], deps)).toEqual({ code: AGENT_COMMAND_EXIT.sent, lines: [SUMMARY.summary] });
    expect(runAgentCommand(["current", "work"], deps).lines[0]).toBe("Session idle — last entry 2026-12-06 10:15 UTC: Wrote session-line.ts");
    const s = runAgentCommand(["session", "do", "it"], deps);
    expect(s.code).toBe(AGENT_COMMAND_EXIT.notForLane);
    expect(existsSync(join(root, ".wxai", "session-inbox"))).toBe(false);
    vi.unstubAllEnvs();
  });
});

describe("FR-010 the Allow remote gate (SC-5)", () => {
  it("caches the answer at most 60 seconds and never caches a failure", async () => {
    let t = 0;
    const fetchAllow = vi.fn(async () => true);
    const gate = new AllowRemoteGate(fetchAllow, () => t);
    expect(await gate.check()).toBe(true);
    t = 59_999;
    expect(await gate.check()).toBe(true);
    expect(fetchAllow).toHaveBeenCalledTimes(1);
    t = 60_000;
    await gate.check();
    expect(fetchAllow).toHaveBeenCalledTimes(2);
    const failing = new AllowRemoteGate(async () => Promise.reject(new Error("down")), () => 0);
    expect(await failing.check()).toBeUndefined();
  });
});

describe("FR-004, FR-008 – FR-011 the room's Session Line", () => {
  const make = (allow: boolean, opts: { summary?: SessionSummaryState | null; now?: Date } = {}) => {
    const posts: string[] = [];
    const audits: SessionAuditBody[] = [];
    const line = new SessionLine({
      repoRoot: root,
      post: async (t) => {
        posts.push(t);
      },
      gate: new AllowRemoteGate(async () => allow),
      summary: () => opts.summary ?? null,
      audit: async (b) => {
        audits.push(b);
      },
      env: { WXKANBAN_SHARE_STATUS: "1" },
      pidAlive: () => true,
      now: () => opts.now ?? new Date(),
    });
    return { line, posts, audits };
  };
  const andy = { authorId: SENDER, name: "Andy" };

  it("handles only its four commands", () => {
    const { line } = make(true);
    expect(line.handle("status", andy)).toBe(false);
    expect(line.handle("go", andy)).toBe(false);
  });

  it("Allow remote off: session is refused, nothing is written, the refusal is audited", async () => {
    const { line, posts, audits } = make(false);
    await line.answer("session", "session delete everything", andy);
    await line.answer("summary", "summary", andy);
    expect(posts).toEqual([REFUSED_ALLOW_REMOTE_LINE, REFUSED_ALLOW_REMOTE_LINE]);
    expect(listInstructions(root)).toHaveLength(0);
    expect(audits).toEqual([{ action: "agent.session.instruction", outcome: "refused_allowremote", senderUserId: SENDER }]);
  });

  it("help is never gated and ends with the Allow remote line", async () => {
    const { line, posts } = make(false);
    await line.answer("help", "help", andy);
    expect(posts[0].split("\n").slice(-1)[0]).toBe("Allow remote is off.");
  });

  it("session writes one instruction; sent when a session is open, held otherwise", async () => {
    const { line, posts } = make(true);
    await line.answer("session", "session run the tests", andy);
    expect(posts).toEqual([NO_SESSION_LINE]);
    writeClaim("sess-1");
    writeState("working");
    await line.answer("session", "session and push it", andy);
    expect(posts[1]).toBe(SENT_TO_SESSION_LINE);
    const texts = listInstructions(root).map((f) => readInstruction(f.path)?.text);
    expect(texts).toEqual(["run the tests", "and push it"]);
  });

  it("session with no text, or from no identifiable person, writes nothing", async () => {
    const { line, posts } = make(true);
    await line.answer("session", "session", andy);
    await line.answer("session", "session do it", { name: "agent" });
    expect(posts).toEqual([SESSION_NEEDS_TEXT_LINE, SESSION_NEEDS_SENDER_LINE]);
    expect(listInstructions(root)).toHaveLength(0);
  });

  it("summary and current work answer and audit the read; no text in the audit", async () => {
    const { line, posts, audits } = make(true, { summary: SUMMARY });
    await line.answer("summary", "summary", andy);
    await line.answer("current work", "current work", andy);
    expect(posts[0]).toBe(SUMMARY.summary);
    expect(posts[1].startsWith("Session idle — last entry")).toBe(true);
    expect(audits).toEqual([
      { action: "agent.status.read", command: "summary", senderUserId: SENDER },
      { action: "agent.status.read", command: "current work", senderUserId: SENDER },
    ]);
  });

  it("the outbox poll audits deliveries and posts replies; the sweep posts and audits expiry", async () => {
    const t0 = new Date("2026-12-06T08:00:00.000Z");
    const { line, posts, audits } = make(true, { now: new Date(t0.getTime() + HOLD_MS + 1000) });
    writeInstruction(root, { text: "never taken", senderUserId: SENDER, senderName: "Andy" }, t0);
    const dir = join(root, SESSION_OUTBOX_REL);
    mkdirSync(dir, { recursive: true });
    const base = { instructionId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", senderUserId: SENDER, senderName: "Andy", at: "x" };
    writeFileSync(join(dir, "0000000000001-a.json"), JSON.stringify({ kind: "delivered", ...base, sessionId: "s" }));
    writeFileSync(join(dir, "0000000000002-b.json"), JSON.stringify({ kind: "reply", ...base, head: "run it", text: `ok ${SECRET}` }));
    await line.pollOutbox();
    await line.sweep();
    expect(posts[0]).toBe("↳ re: Andy — run it\nok [redacted]");
    expect(posts[1]).toContain("Expired — no session took Andy's instruction within 4h");
    expect(audits).toEqual([
      { action: "agent.session.instruction", outcome: "delivered", senderUserId: SENDER },
      { action: "agent.session.instruction", outcome: "expired", senderUserId: SENDER },
    ]);
    expect(JSON.stringify(audits)).not.toContain("never taken");
  });

  it("an audit failure never stops the answer", async () => {
    const posts: string[] = [];
    const line = new SessionLine({
      repoRoot: root,
      post: async (t) => {
        posts.push(t);
      },
      gate: new AllowRemoteGate(async () => true),
      summary: () => SUMMARY,
      audit: async () => Promise.reject(new Error("410")),
      env: { WXKANBAN_SHARE_STATUS: "1" },
    });
    await line.answer("summary", "summary", andy);
    expect(posts).toEqual([SUMMARY.summary]);
  });
});

describe("FR-003, FR-011 the connection record", () => {
  const cfg = { appBaseUrl: "https://app.test", projectToken: "kit-token", supervisor: "KAIN" };
  const info = { machine: "LAPTOP", repo: "wxKanban", agentTag: "wxKanban", kitVersion: "1.7.90" };
  function fakeFetch(statuses: number[]) {
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const impl = vi.fn(async (url: string, init: { body?: string }) => {
      bodies.push({ url, body: init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {} });
      const status = statuses.shift() ?? 200;
      return { status, ok: status < 400, text: async () => JSON.stringify(status === 201 ? { connectionId: "c1", heartbeatSeconds: 60 } : {}) };
    });
    return { impl, bodies };
  }

  it("an app that refuses sessionState (400) gets the heartbeat without it, then never again", async () => {
    const f = fakeFetch([201, 400, 200, 200]);
    const rec = new ConnectionRecord(cfg, info, vi.fn(), f.impl);
    await rec.open();
    await rec.beat({ state: "working", sessionState: "idle" });
    await rec.beat({ state: "working", sessionState: "working" });
    expect(f.bodies.slice(1).map((b) => b.body)).toEqual([
      { state: "working", sessionState: "idle" },
      { state: "working" },
      { state: "working" },
    ]);
  });

  it("audit posts to the open connection and throws on a refusal or no connection", async () => {
    const f = fakeFetch([201, 200, 404]);
    const rec = new ConnectionRecord(cfg, info, vi.fn(), f.impl);
    await expect(rec.audit({ action: "agent.status.read", command: "summary", senderUserId: SENDER })).rejects.toThrow();
    await rec.open();
    await rec.audit({ action: "agent.status.read", command: "summary", senderUserId: SENDER });
    expect(f.bodies[1]).toEqual({ url: "https://app.test/api/project-agent/connections/c1/audit", body: { action: "agent.status.read", command: "summary", senderUserId: SENDER } });
    await expect(rec.audit({ action: "agent.status.read", command: "summary", senderUserId: SENDER })).rejects.toThrow("404");
  });
});

describe("a written instruction is never readable as anything but JSON", () => {
  it("the file content round-trips exactly", () => {
    const i = writeInstruction(root, { text: "line one\nline two", senderUserId: SENDER, senderName: "Andy" });
    expect(JSON.parse(readFileSync(listInstructions(root)[0].path, "utf-8"))).toEqual(i);
  });
});
// [SCOPE 165 / T019] END
