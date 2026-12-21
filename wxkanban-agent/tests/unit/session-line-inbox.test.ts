/**
 * SPEC-165 (SCOPE-165) T037 group B2 — the Session Inbox, the Session Outbox, the session state
 * file and the connection record's sessionState heartbeat, at their edges: the 4,000 / 2,000 / 60 /
 * 20,000 caps, mask-before-cap, malformed instruction and state files, the idle watcher record, and
 * the heartbeat an accepting app gets. Temp folders and a fake fetch only: no network, no database.
 */
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import {
  SESSION_INBOX_REL,
  SESSION_OUTBOX_REL,
  SESSION_STATE_REL,
  SESSION_WATCHER_REL,
  drainOutbox,
  formatReply,
  heartbeatSessionState,
  instructionFileName,
  listInstructions,
  maskAndCap,
  readInstruction,
  readSessionState,
  sweepInbox,
  watcherAlive,
  writeInstruction,
  type OutboxRecord,
} from "../../apps/remote-bridge/src/session-inbox";
import { ConnectionRecord } from "../../apps/remote-bridge/src/connection-record";

// [SCOPE 165 / T037] BEGIN — Session Inbox, Outbox, state file and sessionState heartbeat edge tests (FR-003, FR-004, FR-008, FR-009)
describe("SPEC-165 T037 B2: session-inbox.ts and connection-record.ts edges", () => {
  const SENDER = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "spec165-inbox-b2-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  type ReplyRecord = Extract<OutboxRecord, { kind: "reply" }>;
  const replyRecord = (over: Partial<ReplyRecord> = {}): ReplyRecord => ({
    kind: "reply",
    instructionId: randomUUID(),
    senderUserId: SENDER,
    senderName: "Andy",
    head: "run the tests",
    text: "done",
    pushRefused: false,
    at: "2026-12-19T10:00:00.000Z",
    ...over,
  });

  /** Every instructionSchema field set; `drop` removes keys, `over` replaces values. */
  const instructionBody = (over: Record<string, unknown> = {}, drop: string[] = []): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      version: 1,
      id: randomUUID(),
      text: "run the tests",
      senderUserId: SENDER,
      senderName: "Andy",
      created: "2026-12-19T10:00:00.000Z",
      ...over,
    };
    for (const k of drop) delete body[k];
    return body;
  };

  /** Writes an instruction file by hand under the inbox, named <13-digit ms>-<uuid>.json. */
  const plantInstruction = (body: Record<string, unknown>, createdMs: number): string => {
    const dir = join(root, SESSION_INBOX_REL);
    mkdirSync(dir, { recursive: true });
    const name = instructionFileName(new Date(createdMs), randomUUID());
    writeFileSync(join(dir, name), JSON.stringify(body));
    return name;
  };

  const writeWatcher = (content: string): void => {
    mkdirSync(join(root, SESSION_INBOX_REL), { recursive: true });
    writeFileSync(join(root, SESSION_WATCHER_REL), content);
  };

  it("TC-SEC-021-B2: maskAndCap keeps 3,999 and 4,000 characters and cuts 4,001 to 4,000 ending in an ellipsis", () => {
    const max1 = "a".repeat(3999);
    const max = "a".repeat(4000);
    const over = "a".repeat(4001);

    const r1 = maskAndCap(max1, 4000);
    expect(r1).toBe(max1);
    expect(r1.length).toBe(3999);

    const r2 = maskAndCap(max, 4000);
    expect(r2).toBe(max);
    expect(r2.length).toBe(4000);
    expect(r2.slice(-1)).toBe("a");

    const r3 = maskAndCap(over, 4000);
    expect(r3.length).toBe(4000);
    expect(r3.slice(0, 3999)).toBe(over.slice(0, 3999));
    expect(r3.slice(-1)).toBe("…");
    expect(existsSync(join(root, ".wxai"))).toBe(false);
  });

  it("TC-SEC-021-N1: maskAndCap masks a token that straddles the 4,000 cut before cutting, leaving no fragment", () => {
    const text = `${"a".repeat(3980)} ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ${"b".repeat(100)}`;
    const result = maskAndCap(text, 4000);
    expect(result.length).toBe(4000);
    expect(result).toContain("[redacted]");
    expect(result).not.toContain("ABCDEFGH");
    expect(result).not.toContain("ghp_");
    expect(result.slice(-1)).toBe("…");
    expect(existsSync(join(root, ".wxai"))).toBe(false);
  });

  it("TC-SEC-022-B1: formatReply keeps a 2,000 reply and cuts 2,001, fills an empty reply, keeps a 60 head and cuts 61", () => {
    const line = (rec: ReplyRecord, n: 0 | 1): string => formatReply(rec).split("\n")[n];

    const max = "z".repeat(2000);
    expect(line(replyRecord({ text: max }), 1)).toBe(max);

    const cut = line(replyRecord({ text: "z".repeat(2001) }), 1);
    expect(cut.length).toBe(2000);
    expect(cut.slice(-1)).toBe("…");
    expect(cut.slice(0, 1999)).toBe("z".repeat(1999));

    expect(line(replyRecord({ text: "   " }), 1)).toBe("(the session ended its turn with no message)");

    expect(line(replyRecord({ head: "h".repeat(60) }), 0)).toBe(`↳ re: Andy — ${"h".repeat(60)}`);
    expect(line(replyRecord({ head: "h".repeat(61) }), 0)).toBe(`↳ re: Andy — ${"h".repeat(60)}…`);
    expect(existsSync(join(root, ".wxai"))).toBe(false);
  });

  it("TC-FN-051-N1: writeInstruction refuses a whitespace-only text or an empty sender id with a ZodError and writes no file", () => {
    expect(() => writeInstruction(root, { text: "   ", senderUserId: SENDER, senderName: "Andy" })).toThrow(ZodError);
    expect(() => writeInstruction(root, { text: "run", senderUserId: "", senderName: "Andy" })).toThrow(ZodError);
    expect(listInstructions(root)).toEqual([]);
    const dir = join(root, SESSION_INBOX_REL);
    const left = existsSync(dir) ? readdirSync(dir) : [];
    expect(left.filter((n) => n.endsWith(".json") || n.endsWith(".tmp"))).toEqual([]);
  });

  it("TC-FN-052-B1: readInstruction accepts a stored text of 4,000 characters and returns null for 4,001", () => {
    const now = Date.now();
    const maxName = plantInstruction(instructionBody({ text: "a".repeat(4000) }), now);
    const overName = plantInstruction(instructionBody({ text: "a".repeat(4001) }), now + 1);
    const dir = join(root, SESSION_INBOX_REL);

    expect(() => readInstruction(join(dir, maxName))).not.toThrow();
    const maxRead = readInstruction(join(dir, maxName));
    expect(maxRead).not.toBeNull();
    expect(maxRead?.text.length).toBe(4000);

    expect(() => readInstruction(join(dir, overName))).not.toThrow();
    expect(readInstruction(join(dir, overName))).toBeNull();
  });

  it("TC-FN-052-N2: readInstruction returns null for a file with no sender id or an empty sender name", () => {
    const now = Date.now();
    const dir = join(root, SESSION_INBOX_REL);
    const noId = plantInstruction(instructionBody({}, ["senderUserId"]), now);
    const noName = plantInstruction(instructionBody({ senderName: "" }), now + 1);
    // Control: the same body with every field set does parse, so the null is the sender field's doing.
    const good = plantInstruction(instructionBody(), now + 2);
    expect(readInstruction(join(dir, good))).not.toBeNull();

    expect(() => readInstruction(join(dir, noId))).not.toThrow();
    expect(readInstruction(join(dir, noId))).toBeNull();
    expect(() => readInstruction(join(dir, noName))).not.toThrow();
    expect(readInstruction(join(dir, noName))).toBeNull();
  });

  it("TC-FN-053-N1: sweepInbox deletes an over-4,000 text file and a sender-less file unrun, one onMalformed call each", () => {
    const now = new Date();
    const fresh = now.getTime() - 60_000; // a minute old, well under 4 hours
    const longName = plantInstruction(instructionBody({ text: "a".repeat(4001) }), fresh);
    const noSenderName = plantInstruction(instructionBody({}, ["senderUserId"]), fresh + 1);
    const onMalformed = vi.fn<(name: string) => void>();
    const onExpired = vi.fn();

    sweepInbox(root, now, { onMalformed, onExpired });

    expect(onMalformed).toHaveBeenCalledTimes(2);
    expect(onMalformed.mock.calls.map((c) => c[0]).sort()).toEqual([longName, noSenderName].sort());
    expect(onExpired).not.toHaveBeenCalled();
    expect(listInstructions(root)).toEqual([]);
    expect(existsSync(join(root, SESSION_INBOX_REL, longName))).toBe(false);
    expect(existsSync(join(root, SESSION_INBOX_REL, noSenderName))).toBe(false);
  });

  it("TC-FN-055-N1: watcherAlive is false for another session, an unparseable record or a pid not in use, true for this process", () => {
    const probe = vi.fn((_pid: number) => true);
    const watcherPath = join(root, SESSION_WATCHER_REL);

    writeWatcher(JSON.stringify({ pid: 4242, sessionId: "sess-2" }));
    expect(watcherAlive(root, "sess-1", probe)).toBe(false);
    writeWatcher("{not json");
    expect(watcherAlive(root, "sess-1", probe)).toBe(false);
    writeWatcher(JSON.stringify({ pid: "4242", sessionId: "sess-1" }));
    expect(watcherAlive(root, "sess-1", probe)).toBe(false);

    // 4194304 is the Linux pid ceiling (pid_max), never a live pid; the default probe runs here.
    const unused = JSON.stringify({ pid: 4194304, sessionId: "sess-1" });
    writeWatcher(unused);
    expect(watcherAlive(root, "sess-1")).toBe(false);

    const self = JSON.stringify({ pid: process.pid, sessionId: "sess-1" });
    writeWatcher(self);
    expect(watcherAlive(root, "sess-1")).toBe(true);
    expect(readdirSync(join(root, SESSION_INBOX_REL))).toEqual(["watcher.json"]);
    expect(existsSync(watcherPath)).toBe(true);
  });

  it("TC-FN-056-N1: a state file with an unknown state or non-JSON text reads as no state and no heartbeat sessionState", () => {
    mkdirSync(join(root, ".wxai"), { recursive: true });
    for (const content of [JSON.stringify({ state: "busy", origin: "local", at: "x" }), "{oops"]) {
      writeFileSync(join(root, SESSION_STATE_REL), content);
      expect(() => readSessionState(root)).not.toThrow();
      expect(readSessionState(root)).toBeNull();
      expect(() => heartbeatSessionState(root)).not.toThrow();
      expect(heartbeatSessionState(root)).toBeUndefined();
    }
  });

  it("TC-FN-057-B1: drainOutbox accepts a reply text of 20,000 characters and drops 20,001 as malformed", () => {
    const dir = join(root, SESSION_OUTBOX_REL);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "0000000000001-a.json"), JSON.stringify(replyRecord({ text: "a".repeat(20_000) })));
    writeFileSync(join(dir, "0000000000002-b.json"), JSON.stringify(replyRecord({ text: "a".repeat(20_001) })));
    const onRecord = vi.fn<(rec: OutboxRecord) => void>();
    const onMalformed = vi.fn<(name: string) => void>();

    drainOutbox(root, { onRecord, onMalformed });

    expect(onRecord).toHaveBeenCalledTimes(1);
    const rec = onRecord.mock.calls[0][0];
    expect(rec.kind).toBe("reply");
    expect(rec.kind === "reply" ? rec.text.length : -1).toBe(20_000);
    expect(onMalformed).toHaveBeenCalledTimes(1);
    expect(onMalformed).toHaveBeenCalledWith("0000000000002-b.json");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("TC-FN-058-B1: an accepting app gets sessionState on every heartbeat, and no sessionState key when there is none", async () => {
    const cfg = { appBaseUrl: "https://app.test", projectToken: "kit-token", supervisor: "KAIN" };
    const info = { machine: "LAPTOP", repo: "wxKanban", agentTag: "wxKanban", kitVersion: "1.7.90" };
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let first = true;
    const fetchImpl = vi.fn(async (url: string, init: { body?: string }) => {
      calls.push({ url, body: init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {} });
      const status = first ? 201 : 200;
      const body = first ? { connectionId: "c1", heartbeatSeconds: 60 } : {};
      first = false;
      return { status, ok: true, text: async () => JSON.stringify(body) };
    });
    const warn = vi.fn();
    const rec = new ConnectionRecord(cfg, info, warn, fetchImpl);
    expect(await rec.open()).toBe(true);

    await rec.beat({ state: "working", sessionState: "idle" });
    await rec.beat({ state: "working", sessionState: "idle" });
    const beats = calls.slice(1);
    expect(beats).toHaveLength(2);
    for (const b of beats) {
      expect(b.url).toBe("https://app.test/api/project-agent/connections/c1/heartbeat");
      expect(b.body).toEqual({ state: "working", sessionState: "idle" });
    }

    await rec.beat({ state: "working", sessionState: undefined });
    expect(calls).toHaveLength(4); // open + three heartbeats: no retry request
    expect(calls[3].url).toBe("https://app.test/api/project-agent/connections/c1/heartbeat");
    expect(calls[3].body).toEqual({ state: "working" });
    expect(Object.prototype.hasOwnProperty.call(calls[3].body, "sessionState")).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
// [SCOPE 165 / T037] END
