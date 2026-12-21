/**
 * SPEC-165 (SCOPE-165) T019 — the Room Session Line, Project Agent side: the Session Inbox files,
 * the hold-and-expire sweep, the outbox drain, the room commands (summary, current work, help,
 * session) with the Allow remote gate and audit, the local lane answers, and the heartbeat's
 * sessionState fallback. Temp folders and fakes only: no network, no database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { formatCommandList, resolveCommand, sessionText } from "../../apps/remote-bridge/src/command-set";
import { AGENT_COMMAND_EXIT, runAgentCommand } from "../../apps/remote-bridge/src/command-lane";
import {
  HOLD_MS,
  NO_SESSION_LINE,
  POST_GIVE_UP_MS, // [SCOPE 165 / T039]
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
import { statSync } from "fs"; // [SCOPE 165 / T037]
import type { DestinationStream } from "pino"; // [SCOPE 165 / T037]
import { CommandLane, commandDir, commandFileName, createCommandLogger, renderCommandFile } from "../../apps/remote-bridge/src/command-lane"; // [SCOPE 165 / T037]
import { SESSION_INBOX_REL, type SessionState } from "../../apps/remote-bridge/src/session-inbox"; // [SCOPE 165 / T037]
import {
  SESSION_SUMMARY_REL,
  UNCHECKED_ALLOW_REMOTE_LINE,
  createSessionLineLogger,
  readSummarySnapshot,
  sessionSharingOn,
} from "../../apps/remote-bridge/src/session-line"; // [SCOPE 165 / T037]

// [SCOPE 165 / T019] BEGIN — Room Session Line agent-side tests (FR-001 – FR-012, SC-3 – SC-9)
// [SCOPE 165 / T019] MODIFIED-BY — same-ms Inbox order and SC-4 10-pattern tests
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

  it("writes in the same millisecond still list in write order", () => {
    const same = new Date(5_000_000);
    const texts = Array.from({ length: 25 }, (_, n) => `instruction ${n}`);
    for (const text of texts) writeInstruction(root, { text, senderUserId: SENDER, senderName: "Andy" }, same);
    expect(listInstructions(root).map((f) => readInstruction(f.path)?.text)).toEqual(texts);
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

  it("SC-4: the 10 seeded secret patterns are masked in the inbox, room answers, replies and audits", async () => {
    /** SPEC-155 SC-28 / SPEC-158 seeded patterns: [what is pasted, the part that must never survive]. */
    const seeded: Array<[string, string]> = [
      ["-----BEGIN RSA PRIVATE KEY-----\nMIIBVgIBADANBgkqhkiG9w0BAQEFAASCAT4w\n-----END RSA PRIVATE KEY-----", "MIIBVgIBADANBgkqhkiG9w0BAQEFAASCAT4w"],
      ["postgres://appuser:Sup3rSecret!@db.internal:5432/wxkanban", "Sup3rSecret!"],
      ["Authorization: Bearer abcDEF123456789token", "abcDEF123456789token"],
      ['password: "MyS3cretPass!"', "MyS3cretPass!"],
      ["api_key = 'sk-proj-abcdefghijklmnop'", "sk-proj-abcdefghijklmnop"],
      ["yca_9f8a7b6c5d4e3f2g1h", "yca_9f8a7b6c5d4e3f2g1h"],
      ["sk-ant-api03-abcdefghijklmnopqrstuvwx", "sk-ant-api03-abcdefghijklmnopqrstuvwx"],
      ["github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTU", "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTU"],
      ["AKIAABCDEFGHIJKLMNOP", "AKIAABCDEFGHIJKLMNOP"],
      ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"],
    ];
    const all = seeded.map(([full]) => full);
    const summary: SessionSummaryState = { summary: `Deployed with ${all.join(" and ")}`, lastEntry: `Used ${all.join(", ")}`, blockers: all, summaryAt: SUMMARY.summaryAt };
    const { line, posts, audits } = make(true, { summary });
    writeClaim("sess-1");
    writeState("working");
    for (const full of all) await line.answer("session", `session deploy with ${full}`, { authorId: SENDER, name: "Andy" });
    await line.answer("summary", "summary", andy);
    await line.answer("current work", "current work", andy);
    const replies = all.map((full) =>
      formatReply({ kind: "reply", instructionId: SENDER, senderUserId: SENDER, senderName: `Andy ${full}`, head: full, text: `Done. Used ${full}.`, pushRefused: false, at: "2026-12-06T10:00:00Z" }),
    );
    const inbox = listInstructions(root).map((f) => readFileSync(f.path, "utf8"));
    expect(inbox).toHaveLength(seeded.length);
    const seen = JSON.stringify({ inbox, posts, replies, audits });
    for (const [, core] of seeded) expect(seen, core).not.toContain(core);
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

// [SCOPE 165 / T033] BEGIN — timers catch a failed post; rows 5-7 asserts
// [SCOPE 165 / T035] MODIFIED-BY — the timed sweep's catch is tested on the timer's own run (DQ-37)
describe("T033 timers catch a failed post (DQ-35, tests.md rows 5-7)", () => {
  const SOCKET_DOWN = "socket hang up";
  const failingPost = (): Promise<unknown> => Promise.reject(new Error(SOCKET_DOWN));
  const mockLogger = () => {
    const warn = vi.fn();
    return { warn, logger: { warn, info: vi.fn(), error: vi.fn() } as unknown as Logger };
  };

  it("row 5: a reply whose post rejects is logged by the outbox timer, never an unhandled rejection", async () => {
    const { warn, logger } = mockLogger();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const line = new SessionLine({
      repoRoot: root,
      post: failingPost,
      gate: new AllowRemoteGate(async () => true),
      summary: () => null,
      audit: async () => undefined,
      logger,
      pollMs: 5,
      sweepMs: 5_000,
    });
    const dir = join(root, SESSION_OUTBOX_REL);
    mkdirSync(dir, { recursive: true });
    const base = { instructionId: SENDER, senderUserId: SENDER, senderName: "Andy", at: "2026-12-06T10:00:00Z" };
    writeFileSync(join(dir, "0000000000001-a.json"), JSON.stringify({ kind: "reply", ...base, head: "run it", text: "reply body the log must not carry" }));
    try {
      line.start();
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "outbox-poll-failed", err: SOCKET_DOWN }), expect.any(String)));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain("reply body the log must not carry");
    } finally {
      line.stop();
      process.off("unhandledRejection", unhandled);
    }
  });

  it("row 6: an expired instruction whose expiry post rejects is logged by the sweep, never an unhandled rejection", async () => {
    const { warn, logger } = mockLogger();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const t0 = new Date("2026-12-06T08:00:00.000Z");
    writeInstruction(root, { text: "never taken", senderUserId: SENDER, senderName: "Andy" }, t0);
    const line = new SessionLine({
      repoRoot: root,
      post: failingPost,
      gate: new AllowRemoteGate(async () => true),
      summary: () => null,
      audit: async () => undefined,
      logger,
      now: () => new Date(t0.getTime() + HOLD_MS + 1000),
      pollMs: 5_000,
      sweepMs: 5,
    });
    try {
      line.start();
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "sweep-failed", err: SOCKET_DOWN }), expect.any(String)));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
      expect(listInstructions(root)).toHaveLength(0);
    } finally {
      line.stop();
      process.off("unhandledRejection", unhandled);
    }
  });

  it("row 6b: an expiry post that rejects on the sweep timer's own run is logged, never an unhandled rejection", async () => {
    const { warn, logger } = mockLogger();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const t0 = new Date("2026-12-06T08:00:00.000Z");
    const post = vi.fn(failingPost);
    const line = new SessionLine({
      repoRoot: root,
      post,
      gate: new AllowRemoteGate(async () => true),
      summary: () => null,
      audit: async () => undefined,
      logger,
      now: () => new Date(t0.getTime() + HOLD_MS + 1000),
      pollMs: 5_000,
      sweepMs: 30,
    });
    try {
      // start() sweeps once at once, and the Inbox is empty then: that sweep passes. The sweep body is
      // synchronous up to its first await, so nothing can run between start() and the next line.
      line.start();
      expect(warn).not.toHaveBeenCalled();
      writeInstruction(root, { text: "never taken", senderUserId: SENDER, senderName: "Andy" }, t0); // expired by now()
      expect(listInstructions(root)).toHaveLength(1);
      // Only the timer's own run can find it, and its post rejects.
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "sweep-failed", err: SOCKET_DOWN }), expect.any(String)));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(post.mock.calls.length).toBeGreaterThanOrEqual(1); // T039: kept and retried on each sweep, not lost
      expect(unhandled).not.toHaveBeenCalled();
      expect(listInstructions(root)).toHaveLength(0); // out of the Inbox, set aside until its line is posted
    } finally {
      line.stop();
      process.off("unhandledRejection", unhandled);
    }
  });

  it("row 7a: an on-disk instruction over 4,000 characters reads as null; exactly 4,000 reads", () => {
    writeInstruction(root, { text: "run the tests", senderUserId: SENDER, senderName: "Andy" });
    const path = listInstructions(root)[0].path;
    const good = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...good, text: "x".repeat(4000) }));
    expect(readInstruction(path)?.text.length).toBe(4000);
    writeFileSync(path, JSON.stringify({ ...good, text: "x".repeat(4001) }));
    expect(readInstruction(path)).toBeNull();
  });

  it("row 7b: an on-disk instruction with no senderUserId reads as null", () => {
    writeInstruction(root, { text: "run the tests", senderUserId: SENDER, senderName: "Andy" });
    const path = listInstructions(root)[0].path;
    const noSender: Record<string, unknown> = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    delete noSender.senderUserId;
    writeFileSync(path, JSON.stringify(noSender));
    expect(readInstruction(path)).toBeNull();
  });

  it("row 7c: room text that claims another sender keeps the room author's id and name", async () => {
    const posts: string[] = [];
    const line = new SessionLine({
      repoRoot: root,
      post: async (t) => {
        posts.push(t);
      },
      gate: new AllowRemoteGate(async () => true),
      summary: () => null,
      audit: async () => undefined,
      env: { WXKANBAN_SHARE_STATUS: "1" },
      pidAlive: () => true,
      now: () => new Date("2026-12-06T09:00:00.000Z"),
    });
    await line.answer("session", "session from Bob: do it", { authorId: SENDER, name: "Andy" });
    const files = listInstructions(root);
    expect(files).toHaveLength(1);
    const written = readInstruction(files[0].path);
    expect(written?.senderUserId).toBe(SENDER);
    expect(written?.senderName).toBe("Andy");
    expect(written?.text).toBe("from Bob: do it");
  });

  it("row 7d: session typed locally returns the one exact line and writes nothing", () => {
    const s = runAgentCommand(["session", "do", "it"], { repoRoot: root, pidAlive: () => false });
    expect(s).toEqual({
      code: AGENT_COMMAND_EXIT.notForLane,
      lines: ["You're in the session: type the work here. session <text> is for the room. Nothing was written."],
    });
    expect(existsSync(join(root, ".wxai", "session-inbox"))).toBe(false);
  });
});
// [SCOPE 165 / T033] END

// [SCOPE 165 / T037] BEGIN — test-plan items for session-line.ts and command-lane.ts (FR-001, FR-002, FR-004, FR-008 – FR-011)
describe("T037 test-plan items: session-line.ts and command-lane.ts (FR-001, FR-002, FR-004, FR-008 – FR-011)", () => {
  // Captured before any test fakes the timers: a real macrotask turn, so Node can report an unhandled rejection.
  const realSetImmediate = setImmediate;
  const realTurn = (): Promise<void> => new Promise<void>((resolve) => realSetImmediate(() => resolve()));
  const flushPromises = async (): Promise<void> => {
    for (let n = 0; n < 20; n++) await Promise.resolve();
  };
  const andy = { authorId: SENDER, name: "Andy" };
  const idle: SessionState = { state: "idle", origin: "local", at: "2026-12-06T10:15:00.000Z" };
  const replyBase = { instructionId: SENDER, senderUserId: SENDER, senderName: "Andy", at: "2026-12-06T10:00:00Z" };

  /** A Pino destination that keeps every JSON line. */
  const captureSink = (): { lines: string[]; sink: DestinationStream } => {
    const lines: string[] = [];
    return {
      lines,
      sink: {
        write(s: string) {
          lines.push(s);
        },
      },
    };
  };

  /** A real SessionLine; only the room post, the gate's server call, the audit client and the clock are fakes. */
  const makeLine = (o: {
    fetchAllow: () => Promise<boolean>;
    summary?: SessionSummaryState | null;
    sink?: DestinationStream;
    post?: (text: string) => Promise<unknown>;
  }) => {
    const posts: string[] = [];
    const audits: SessionAuditBody[] = [];
    const line = new SessionLine({
      repoRoot: root,
      post:
        o.post ??
        (async (t: string) => {
          posts.push(t);
        }),
      gate: new AllowRemoteGate(o.fetchAllow, Date.now, 0),
      summary: () => o.summary ?? null,
      audit: async (b) => {
        audits.push(b);
      },
      logger: o.sink ? createSessionLineLogger(o.sink) : undefined,
      env: { WXKANBAN_SHARE_STATUS: "1" },
      pidAlive: () => true,
    });
    return { line, posts, audits };
  };

  const dropReply = (name: string, extra: Record<string, unknown> = {}): string => {
    const dir = join(root, SESSION_OUTBOX_REL);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify({ kind: "reply", ...replyBase, head: "run it", text: "done", ...extra }));
    return path;
  };

  const allFiles = (): string[] => (readdirSync(root, { recursive: true }) as string[]).map(String).sort();

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("TC-FN-001-N1: snapshot write under a plain file throws nothing and writes nothing", () => {
    const fileRoot = join(root, "plain-file");
    writeFileSync(fileRoot, "plain content\n");
    expect(writeSummarySnapshot(fileRoot, SUMMARY)).toBeUndefined();
    expect(readSummarySnapshot(fileRoot)).toBeNull();
    expect(statSync(fileRoot).isFile()).toBe(true);
    expect(readFileSync(fileRoot, "utf-8")).toBe("plain content\n");
    expect(readdirSync(root)).toEqual(["plain-file"]);
  });

  it("TC-FN-001-R1: a failed later snapshot write keeps the earlier snapshot readable", () => {
    writeSummarySnapshot(root, { ...SUMMARY, summary: "first summary" });
    const file = join(root, SESSION_SUMMARY_REL);
    mkdirSync(`${file}.${process.pid}.tmp`);
    expect(writeSummarySnapshot(root, { ...SUMMARY, summary: "second summary" })).toBeUndefined();
    expect(readSummarySnapshot(root)?.summary).toBe("first summary");
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["blockers", "lastEntry", "summary", "summaryAt"]);
  });

  it("TC-SEC-001: a seeded token in summary, last entry and blockers is masked before the snapshot reaches disk", () => {
    const state: SessionSummaryState = {
      summary: `summary uses ${SECRET}`,
      lastEntry: `entry uses ${SECRET}`,
      blockers: [`blocker uses ${SECRET}`],
      summaryAt: SUMMARY.summaryAt,
    };
    expect(() => writeSummarySnapshot(root, state)).not.toThrow();
    const raw = readFileSync(join(root, SESSION_SUMMARY_REL), "utf-8");
    expect(raw).not.toContain(SECRET);
    expect(raw.split("[redacted]").length - 1).toBeGreaterThanOrEqual(3);
    for (const rel of allFiles()) {
      const p = join(root, rel);
      if (statSync(p).isFile()) expect(readFileSync(p, "utf-8"), rel).not.toContain(SECRET);
    }
  });

  it("TC-FN-002-B2: current work caps the last entry at 500 characters", () => {
    const at = (n: number): string[] =>
      currentWorkLines({ sharing: true, state: idle, summary: { summary: "s", lastEntry: "a".repeat(n), blockers: [], summaryAt: null } });
    const head = "Session idle — last entry: ";
    expect(at(499)[0]).toBe(`${head}${"a".repeat(499)}`);
    expect(at(500)[0]).toBe(`${head}${"a".repeat(500)}`);
    const capped = at(501)[0];
    expect(capped).toBe(`${head}${"a".repeat(499)}…`);
    expect(capped.slice(head.length).length).toBe(500);
  });

  it("TC-SEC-002: no Session Line log line carries instruction text or a seeded secret", async () => {
    const { lines, sink } = captureSink();
    let allow = true;
    const { line } = makeLine({ fetchAllow: async () => allow, sink });
    writeClaim("sess-1");
    writeState("working");
    const instruction = `session deploy with ${SECRET}`;
    await line.answer("session", instruction, andy);
    const parsed = (): Array<Record<string, unknown>> => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed().some((l) => l.component === "session-line" && l.event === "queued")).toBe(true);
    allow = false;
    await line.answer("session", instruction, andy);
    expect(parsed().some((l) => l.event === "refused" && l.command === "session")).toBe(true);
    dropReply("0000000000001-a.json", { head: "deploy with", text: `deployed with ${SECRET}` });
    await line.pollOutbox();
    expect(parsed().some((l) => l.event === "reply" && typeof l.instructionId === "string" && l.instructionId.length > 0)).toBe(true);
    for (const l of lines) {
      expect(l).not.toContain("deploy with");
      expect(l).not.toContain(SECRET);
    }
  });

  it("TC-FN-003: start sweeps at once and polls the outbox every 1,000 ms; stop ends both", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-06T14:00:00.000Z") });
    writeInstruction(root, { text: "never taken", senderUserId: SENDER, senderName: "Andy" }, new Date(Date.now() - HOLD_MS - 1000));
    dropReply("0000000000001-a.json");
    const { line, posts } = makeLine({ fetchAllow: async () => true });
    line.start();
    try {
      await flushPromises();
      expect(posts).toHaveLength(1);
      expect(posts[0]).toContain("Expired — no session took");
      await vi.advanceTimersByTimeAsync(1000);
      await flushPromises();
      expect(posts).toHaveLength(2);
      expect(posts[1].startsWith("↳ re: ")).toBe(true);
    } finally {
      line.stop();
    }
    const second = dropReply("0000000000002-b.json");
    await vi.advanceTimersByTimeAsync(120_000);
    await flushPromises();
    expect(posts).toHaveLength(2);
    expect(existsSync(second)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("TC-FN-003-C1: a second start is ignored: one immediate sweep and one poll timer", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-06T14:00:00.000Z") });
    writeInstruction(root, { text: "never taken", senderUserId: SENDER, senderName: "Andy" }, new Date(Date.now() - HOLD_MS - 1000));
    dropReply("0000000000001-a.json");
    const { line, posts, audits } = makeLine({ fetchAllow: async () => true });
    try {
      line.start();
      line.start();
      await flushPromises();
      expect(posts.filter((p) => p.includes("Expired — no session took"))).toHaveLength(1);
      expect(audits.filter((a) => a.action === "agent.session.instruction" && a.outcome === "expired")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1000);
      await flushPromises();
      expect(posts.filter((p) => p.startsWith("↳ re: "))).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(2);
    } finally {
      line.stop();
    }
  });

  it("TC-FN-003-R1: a rejected room post in a timer-driven poll leaves no unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    vi.useFakeTimers({ now: new Date("2026-12-06T14:00:00.000Z") });
    const { lines, sink } = captureSink();
    const post = vi.fn<(text: string) => Promise<unknown>>().mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValue(undefined);
    const { line } = makeLine({ fetchAllow: async () => true, sink, post });
    try {
      dropReply("0000000000001-a.json");
      line.start();
      await vi.advanceTimersByTimeAsync(1000);
      await flushPromises();
      await realTurn();
      await realTurn();
      expect(unhandled).toHaveBeenCalledTimes(0);
      dropReply("0000000000002-b.json");
      await vi.advanceTimersByTimeAsync(1000);
      await flushPromises();
      await realTurn();
      await realTurn();
      expect(post).toHaveBeenCalledTimes(3); // T039: the failed reply is posted again on the next poll, then the new one
      expect(post.mock.calls[1][0].startsWith("↳ re: ")).toBe(true);
      expect(unhandled).toHaveBeenCalledTimes(0);
      const failed = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "outbox-poll-failed");
      expect(failed).toHaveLength(1);
      expect(failed[0].err).toBe("fetch failed");
    } finally {
      line.stop();
      process.off("unhandledRejection", unhandled);
    }
  });

  it("TC-FN-004-N1: a missing or malformed snapshot reads as none and local summary says no summary yet", () => {
    vi.stubEnv("WXKANBAN_SHARE_STATUS", "1");
    const file = join(root, SESSION_SUMMARY_REL);
    const deps = { repoRoot: root, pidAlive: () => false };
    // row 1: missing
    expect(readSummarySnapshot(root)).toBeNull();
    expect(runAgentCommand(["summary"], deps)).toEqual({ code: 0, lines: [SUMMARY_NONE] });
    expect(existsSync(file)).toBe(false);
    // rows 2 and 3: not JSON, wrong shape
    mkdirSync(join(root, ".wxai"), { recursive: true });
    for (const content of ["{oops", JSON.stringify({ summary: "x" })]) {
      writeFileSync(file, content);
      expect(() => readSummarySnapshot(root)).not.toThrow();
      expect(readSummarySnapshot(root)).toBeNull();
      expect(runAgentCommand(["summary"], deps)).toEqual({ code: 0, lines: [SUMMARY_NONE] });
      expect(readFileSync(file, "utf-8")).toBe(content);
    }
  });

  it("TC-FN-005-N1: sharing off by env switch 0 or by shareStatus false answers the sharing-off lines locally", () => {
    writeSummarySnapshot(root, SUMMARY);
    const deps = { repoRoot: root, pidAlive: () => false };
    const check = (): void => {
      const before = allFiles();
      expect(sessionSharingOn(root, process.env)).toBe(false);
      expect(runAgentCommand(["summary"], deps).lines).toEqual(["no summary — status sharing is off on this machine"]);
      expect(runAgentCommand(["current", "work"], deps).lines).toEqual([CURRENT_WORK_SHARING_OFF]);
      expect(CURRENT_WORK_SHARING_OFF).toBe("no current work — status sharing is off on this machine");
      expect(allFiles()).toEqual(before);
    };
    // row 1: WXKANBAN_SHARE_STATUS=0, no settings file
    vi.stubEnv("WXKANBAN_SHARE_STATUS", "0");
    check();
    // row 2: unset, workspace setting false
    vi.stubEnv("WXKANBAN_SHARE_STATUS", undefined);
    expect(process.env.WXKANBAN_SHARE_STATUS).toBeUndefined();
    mkdirSync(join(root, ".vscode"), { recursive: true });
    writeFileSync(join(root, ".vscode", "settings.json"), JSON.stringify({ "wxkanban.projectAgent.shareStatus": false }));
    check();
  });

  it("TC-SEC-003-N1: session is refused when Allow remote cannot be checked: unchecked line, no file, no audit", async () => {
    const { line, posts, audits } = makeLine({ fetchAllow: async () => Promise.reject(new Error("down")) });
    await line.answer("session", "session run the tests", andy);
    expect(posts).toEqual(["Cannot execute — Allow remote could not be checked just now. Try again in a minute."]);
    expect(posts).toEqual([UNCHECKED_ALLOW_REMOTE_LINE]);
    expect(listInstructions(root)).toHaveLength(0);
    expect(audits).toHaveLength(0);
    expect(existsSync(join(root, SESSION_INBOX_REL))).toBe(false);
  });

  it("TC-FN-007-N1: no audit row for a sender with no author id or a non-UUID id; an upper-case UUID is lower-cased", async () => {
    const { line, posts, audits } = makeLine({ fetchAllow: async () => true, summary: SUMMARY });
    await line.answer("summary", "summary", { name: "agent" });
    expect(posts).toEqual(["Built the session line; tests next."]);
    expect(audits).toHaveLength(0);
    await line.answer("summary", "summary", { authorId: "not-a-uuid", name: "Bob" });
    expect(posts).toEqual(["Built the session line; tests next.", "Built the session line; tests next."]);
    expect(audits).toHaveLength(0);
    await line.answer("summary", "summary", { authorId: SENDER.toUpperCase(), name: "Andy" });
    expect(audits).toHaveLength(1);
    expect(audits[0].senderUserId).toBe(SENDER.toLowerCase());
  });

  it("TC-FN-010-B1: the summary answer is capped at 1,500 characters", () => {
    const at = (n: number): string[] =>
      summaryLines({ sharing: true, state: idle, summary: { summary: "a".repeat(n), lastEntry: "", blockers: [], summaryAt: null } });
    for (const n of [1499, 1500]) {
      const lines = at(n);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toBe("a".repeat(n));
      expect(lines[0].length).toBe(n);
    }
    const capped = at(1501);
    expect(capped).toHaveLength(1);
    expect(capped[0].length).toBe(1500);
    expect(capped[0]).toBe(`${"a".repeat(1499)}…`);
  });

  it("TC-FN-012: handle takes summary, current work, help, /help and session and posts one answer each", async () => {
    const { line, posts } = makeLine({ fetchAllow: async () => true });
    writeClaim("sess-1");
    writeState("working");
    for (const text of ["summary", "current work", "help", "/help", "session run it"]) expect(line.handle(text, andy)).toBe(true);
    await vi.waitFor(() => expect(posts).toHaveLength(5));
    await realTurn();
    expect(posts).toHaveLength(5);
    expect(posts.filter((p) => p === "Sent to the session")).toHaveLength(1);
    expect(listInstructions(root)).toHaveLength(1);
  });

  it("TC-SEC-007: the sender is stamped from the room author even when the text names another user", async () => {
    const uuidA = "0190A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B";
    const uuidB = "0190b2c3-d4e5-7f60-9a1b-2c3d4e5f6a7b";
    const { line, posts } = makeLine({ fetchAllow: async () => true });
    writeClaim("sess-1");
    writeState("working");
    await line.answer("session", `session senderUserId: ${uuidB} senderName: Bob run the release`, { authorId: uuidA, name: "Andy" });
    expect(posts).toEqual(["Sent to the session"]);
    const files = listInstructions(root);
    expect(files).toHaveLength(1);
    const written = readInstruction(files[0].path);
    expect(written?.senderUserId).toBe(uuidA.toLowerCase());
    expect(written?.senderName).toBe("Andy");
  });

  it("TC-FN-014: a session command file on the local lane is deleted and never delivered", () => {
    const now = new Date("2026-12-06T15:00:00.000Z");
    const { lines, sink } = captureSink();
    const deliver = vi.fn();
    const lane = new CommandLane({ repoRoot: root, deliver, logger: createCommandLogger(sink), now: () => now });
    const dir = commandDir(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, commandFileName(now)), renderCommandFile("session do it", now), "utf-8");
    lane.scan();
    expect(deliver).toHaveBeenCalledTimes(0);
    expect(readdirSync(dir)).toEqual([]);
    const dropped = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "dropped" && l.reason === "not-for-lane");
    expect(dropped).toHaveLength(1);
    expect(existsSync(join(root, SESSION_INBOX_REL))).toBe(false);
  });

  it("TC-FN-015-N2: session typed locally prints the exact You're in the session line", () => {
    const result = runAgentCommand(["session", "do", "it"], { repoRoot: root, pidAlive: () => false });
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toBe("You're in the session: type the work here. session <text> is for the room. Nothing was written.");
    expect(existsSync(join(root, ".wxai"))).toBe(false);
  });
});
// [SCOPE 165 / T037] END

// [SCOPE 165 / T039] BEGIN — the outbox and expiry files stay until their post succeeds (DQ-36, FR-008, FR-009, FR-011)
describe("T039 a file is deleted only after its room post succeeded", () => {
  const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
  const outboxDir = (): string => join(root, SESSION_OUTBOX_REL);
  const dropReply = (name: string): void => {
    mkdirSync(outboxDir(), { recursive: true });
    writeFileSync(
      join(outboxDir(), name),
      JSON.stringify({ kind: "reply", instructionId: ID, senderUserId: SENDER, senderName: "Andy", head: "run it", text: "done", at: "2026-12-06T10:00:00Z" }),
    );
  };
  const dropDelivered = (name: string): void => {
    mkdirSync(outboxDir(), { recursive: true });
    writeFileSync(
      join(outboxDir(), name),
      JSON.stringify({ kind: "delivered", instructionId: ID, senderUserId: SENDER, senderName: "Andy", sessionId: "sess-1", at: "2026-12-06T10:00:00Z" }),
    );
  };
  const names = (dir: string): string[] => readdirSync(dir).filter((n) => n.endsWith(".json"));
  const inboxDir = (): string => join(root, ".wxai", "session-inbox");

  const harness = (results: Array<boolean | "reject">, t0: Date) => {
    const clock = { ms: t0.getTime() };
    const posts: string[] = [];
    const audits: SessionAuditBody[] = [];
    const logged: Array<Record<string, unknown>> = [];
    let n = 0;
    const post = async (text: string): Promise<unknown> => {
      posts.push(text);
      const r = results[Math.min(n, results.length - 1)];
      n += 1;
      if (r === "reject") throw new Error("socket hang up");
      return r;
    };
    const dest: DestinationStream = { write: (s: string) => void logged.push(JSON.parse(s) as Record<string, unknown>) };
    const line = new SessionLine({
      repoRoot: root,
      post,
      gate: new AllowRemoteGate(async () => true),
      summary: () => null,
      audit: async (b) => void audits.push(b),
      logger: createSessionLineLogger(dest),
      now: () => new Date(clock.ms),
    });
    return { line, clock, posts, audits, logged };
  };
  const T0 = new Date("2026-12-06T14:00:00.000Z");

  it("a failed post keeps the file; the next poll posts it once and deletes it; no second post after that", async () => {
    dropReply("0000000000001-a.json");
    const { line, posts, audits } = harness([false, true], T0);
    await line.pollOutbox();
    expect(posts).toHaveLength(1);
    expect(names(outboxDir())).toEqual(["0000000000001-a.json"]);
    await line.pollOutbox();
    expect(posts).toHaveLength(2);
    expect(posts[1]).toBe(posts[0]);
    expect(names(outboxDir())).toEqual([]);
    await line.pollOutbox();
    await line.pollOutbox();
    expect(posts).toHaveLength(2);
    expect(audits).toEqual([]);
  });

  it("a post that rejects keeps the file too, and logs it once per try", async () => {
    dropReply("0000000000001-a.json");
    const { line, posts, logged } = harness(["reject", true], T0);
    await line.pollOutbox();
    expect(names(outboxDir())).toHaveLength(1);
    expect(logged.filter((l) => l.event === "outbox-poll-failed")).toHaveLength(1);
    await line.pollOutbox();
    expect(names(outboxDir())).toEqual([]);
    expect(posts).toHaveLength(2);
  });

  it("posts that fail for an hour are given up: logged, audited post_failed, deleted; nothing more is posted", async () => {
    dropReply("0000000000001-a.json");
    const { line, clock, posts, audits, logged } = harness([false], T0);
    await line.pollOutbox(); // first failure starts the clock
    clock.ms = T0.getTime() + POST_GIVE_UP_MS - 1;
    await line.pollOutbox();
    expect(names(outboxDir())).toHaveLength(1);
    expect(audits).toEqual([]);
    clock.ms = T0.getTime() + POST_GIVE_UP_MS;
    await line.pollOutbox();
    expect(names(outboxDir())).toEqual([]);
    expect(posts).toHaveLength(3);
    expect(audits).toEqual([{ action: "agent.session.instruction", outcome: "post_failed", senderUserId: SENDER }]);
    const gaveUp = logged.filter((l) => l.event === "post-given-up");
    expect(gaveUp).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toContain("done"); // the reply text is never logged
    await line.pollOutbox();
    expect(posts).toHaveLength(3);
    expect(audits).toHaveLength(1);
  });

  it("a delivery receipt has no post: it is audited once and deleted", async () => {
    dropDelivered("0000000000001-a.json");
    const { line, posts, audits } = harness([false], T0);
    await line.pollOutbox();
    await line.pollOutbox();
    expect(posts).toEqual([]);
    expect(audits).toEqual([{ action: "agent.session.instruction", outcome: "delivered", senderUserId: SENDER }]);
    expect(names(outboxDir())).toEqual([]);
  });

  it("two polls at once never post one file twice", async () => {
    dropReply("0000000000001-a.json");
    const release: Array<(v: boolean) => void> = [];
    const posts: string[] = [];
    const line = new SessionLine({
      repoRoot: root,
      post: (t) => {
        posts.push(t);
        return new Promise<boolean>((resolve) => release.push(resolve));
      },
      gate: new AllowRemoteGate(async () => true),
      summary: () => null,
      audit: async () => undefined,
    });
    const first = line.pollOutbox();
    const second = line.pollOutbox();
    await second; // skipped: the first still runs
    expect(posts).toHaveLength(1);
    release[0](true);
    await first;
    expect(names(outboxDir())).toEqual([]);
    expect(posts).toHaveLength(1);
  });

  it("an expiry line whose post failed stays set aside, is posted again by the next sweep, once, and audited once", async () => {
    writeInstruction(root, { text: "never taken", senderUserId: SENDER, senderName: "Andy" }, T0);
    const { line, clock, posts, audits } = harness([false, true], new Date(T0.getTime() + HOLD_MS + 1000));
    await line.sweep();
    expect(posts).toHaveLength(1);
    expect(audits).toEqual([]);
    expect(listInstructions(root)).toHaveLength(0);
    expect(readdirSync(inboxDir()).filter((n) => n.startsWith(".expired-"))).toHaveLength(1);
    clock.ms += 1000;
    await line.sweep();
    expect(posts).toHaveLength(2);
    expect(posts[1]).toBe(posts[0]);
    expect(audits).toEqual([{ action: "agent.session.instruction", outcome: "expired", senderUserId: SENDER }]);
    expect(readdirSync(inboxDir()).filter((n) => n.startsWith(".expired-"))).toEqual([]);
    await line.sweep();
    expect(posts).toHaveLength(2);
    expect(audits).toHaveLength(1);
  });

  it("an expiry line that fails for an hour is given up: audited post_failed (never expired), deleted", async () => {
    writeInstruction(root, { text: "never taken", senderUserId: SENDER, senderName: "Andy" }, T0);
    const start = T0.getTime() + HOLD_MS + 1000;
    const { line, clock, posts, audits, logged } = harness([false], new Date(start));
    await line.sweep();
    clock.ms = start + POST_GIVE_UP_MS;
    await line.sweep();
    expect(posts).toHaveLength(2);
    expect(audits).toEqual([{ action: "agent.session.instruction", outcome: "post_failed", senderUserId: SENDER }]);
    expect(logged.filter((l) => l.event === "post-given-up")).toHaveLength(1);
    expect(readdirSync(inboxDir()).filter((n) => n.startsWith(".expired-"))).toEqual([]);
    await line.sweep();
    expect(posts).toHaveLength(2);
  });

  it("drainOutbox: a handler that answers false keeps the file; undefined counts as posted; malformed files still go unrun", async () => {
    dropReply("0000000000001-a.json");
    dropReply("0000000000002-b.json");
    writeFileSync(join(outboxDir(), "0000000000003-c.json"), "{not json");
    const failures = new Map<string, number>();
    const seen: string[] = [];
    const bad: string[] = [];
    await drainOutbox(root, { onRecord: () => void seen.push("x"), onMalformed: (n) => void bad.push(n) }, { failures });
    expect(seen).toHaveLength(2);
    expect(bad).toEqual(["0000000000003-c.json"]);
    expect(names(outboxDir())).toEqual([]);
    dropReply("0000000000004-d.json");
    await drainOutbox(root, { onRecord: () => false, onMalformed: () => undefined }, { failures });
    expect(names(outboxDir())).toEqual(["0000000000004-d.json"]);
    expect(failures.size).toBe(1);
  });
});
// [SCOPE 165 / T039] END
