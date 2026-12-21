// [SCOPE 165 / T028] BEGIN — hardening of the Session Inbox hooks: take undone when the state cannot be written (FR-006),
// pid checks (FR-007), the reply fallback from the instruction's own turn (FR-008), the give-up note (FR-010).
/**
 * SPEC-165 T028 — the low-risk hardening items, tested against the shared lib and the outbox schema. The
 * hook-level cases (masker missing, arm command quoting, the Stop-hook give-up path) are in
 * session-inbox-hooks.test.ts; the push guard's fail-closed cases are in session-push-guard.test.ts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { pathToFileURL } from "url";
import { listInstructions, outboxSchema, writeInstruction } from "../../apps/remote-bridge/src/session-inbox";

const REMOTE = resolve(__dirname, "..", "..", "..", "_wxAI", "remote");
const SENDER = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

interface Lib {
  takeWithState: (root: string, sessionId: string, via: "hook" | "watcher", extra?: Record<string, unknown>) => unknown;
  pidAlive: (pid: number) => boolean;
  replyAfterInstruction: (transcriptPath: string, marker: string) => string;
  GIVE_UP_REPLY: string;
  NO_MESSAGE_REPLY: string;
  WITHHELD_REPLY: string;
}
let lib: Lib;
beforeAll(async () => {
  lib = (await import(pathToFileURL(join(REMOTE, "session-inbox-lib.mjs")).href)) as Lib;
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spec165-hardening-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
describe("T028 item 1: a take whose state cannot be written is undone", () => {
  it("the instruction stays in the Inbox, no lock is left, a stderr note is written, and the take throws TAKE_UNDONE", () => {
    writeInstruction(root, { text: "run the tests", senderUserId: SENDER, senderName: "Andy" });
    // The state file path is a directory: the atomic write onto it fails.
    mkdirSync(join(root, ".wxai", "session-state.json"), { recursive: true });
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let code: unknown = null;
    try {
      lib.takeWithState(root, "sess-1", "hook");
    } catch (e) {
      code = (e as { code?: unknown }).code;
    }
    expect(code).toBe("TAKE_UNDONE");
    expect(listInstructions(root)).toHaveLength(1);
    expect(readdirSync(join(root, ".wxai", "session-inbox")).filter((n) => n.startsWith(".lock-"))).toEqual([]);
    expect(err.mock.calls.map((c) => String(c[0])).join("")).toContain("was undone");
  });

  it("with nothing waiting the take returns null and writes nothing", () => {
    mkdirSync(join(root, ".wxai", "session-inbox"), { recursive: true });
    expect(lib.takeWithState(root, "sess-1", "hook")).toBeNull();
    expect(existsSync(join(root, ".wxai", "session-state.json"))).toBe(false);
  });
});

describe("T028 item 3: pidAlive never calls a pid that cannot be a process alive", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("pid %s is not alive", (pid) => {
    expect(lib.pidAlive(pid)).toBe(false);
  });

  it("the current process is alive", () => {
    expect(lib.pidAlive(process.pid)).toBe(true);
  });
});

describe("T028 item 6: the reply fallback reads only the instruction's own turn", () => {
  const marker = "[Session Instruction 0190aaaa-bbbb-7ccc-8ddd-eeeeffff0000 from Andy";
  const user = (text: string): string => `${JSON.stringify({ type: "user", message: { content: text } })}\n`;
  const asst = (text: string): string => `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } })}\n`;
  let transcript: string;
  beforeEach(() => {
    transcript = join(root, "transcript.jsonl");
  });

  it("returns the last assistant text written after the instruction line", () => {
    writeFileSync(transcript, asst("an earlier local answer") + user(`${marker}] deploy it`) + asst("first step") + asst("Deployed."));
    expect(lib.replyAfterInstruction(transcript, marker)).toBe("Deployed.");
  });

  it("an earlier turn's text is never the reply: nothing after the instruction line gives ''", () => {
    writeFileSync(transcript, asst("a local answer, before the instruction") + user(`${marker}] deploy it`));
    expect(lib.replyAfterInstruction(transcript, marker)).toBe("");
  });

  it("no instruction line, or no transcript: ''", () => {
    writeFileSync(transcript, asst("local only"));
    expect(lib.replyAfterInstruction(transcript, marker)).toBe("");
    expect(lib.replyAfterInstruction(join(root, "missing.jsonl"), marker)).toBe("");
  });

  it("the fixed no-message line is a fixed text, and the outbox schema accepts it as a reply", () => {
    expect(lib.NO_MESSAGE_REPLY).toMatch(/^No message: /);
    const ok = outboxSchema.safeParse({
      kind: "reply",
      instructionId: "0190aaaa-bbbb-7ccc-8ddd-eeeeffff0000",
      senderUserId: SENDER,
      senderName: "Andy",
      head: "deploy it",
      text: lib.NO_MESSAGE_REPLY,
      at: new Date().toISOString(),
    });
    expect(ok.success).toBe(true);
  });
});

describe("T028 item 7: the give-up note", () => {
  it("the fixed give-up text passes the outbox schema as a reply, and names no instruction text", () => {
    expect(lib.GIVE_UP_REPLY).toMatch(/^Not started: .* Send it again\.$/);
    const ok = outboxSchema.safeParse({
      kind: "reply",
      instructionId: "0190aaaa-bbbb-7ccc-8ddd-eeeeffff0000",
      senderUserId: SENDER,
      senderName: "Andy",
      head: "run the tests",
      text: lib.GIVE_UP_REPLY,
      at: new Date().toISOString(),
    });
    expect(ok.success).toBe(true);
  });
});

describe("T028 item 2: a withheld reply is a fixed line", () => {
  it("the withheld text names the masker and carries no reply text", () => {
    expect(lib.WITHHELD_REPLY).toMatch(/^Reply withheld: the secret masker/);
    expect(lib.WITHHELD_REPLY).not.toContain("Deployed");
  });
});
// [SCOPE 165 / T028] END

// [SCOPE 165 / T041] BEGIN — direct tests of the take, the undo and the shared turn read (TC-FN-401, TC-FN-405-N1, TC-SEC-103, TC-SEC-103-N1)
interface TurnLib {
  takeWithState: (root: string, sessionId: string, via: "hook" | "watcher") => { id: string } | null;
  takeOldest: (root: string) => { id: string } | null;
  untake: (instruction: unknown) => boolean;
  readState: (root: string) => { state: string; origin: string; sessionId: string; via?: string } | null;
  writeState: (root: string, state: Record<string, unknown>) => void;
  instructionTurn: (root: string, input: { session_id: string; transcript_path: string }) => { turn: { origin: string }; own: boolean } | null;
}
let turnLib: TurnLib;
beforeAll(async () => {
  turnLib = (await import(pathToFileURL(join(REMOTE, "session-inbox-lib.mjs")).href)) as TurnLib;
});
const stateFile = (dir: string): string => join(dir, ".wxai", "session-state.json");
const inboxFiles = (dir: string): string[] => readdirSync(join(dir, ".wxai", "session-inbox")).filter((n) => n.endsWith(".json") && n !== "watcher.json");

describe("T041: takeWithState, the happy path", () => {
  it("TC-FN-401: moves the oldest instruction into working state and writes the state file", () => {
    const first = writeInstruction(root, { text: "run the tests", senderUserId: SENDER, senderName: "Andy" });
    expect(existsSync(stateFile(root))).toBe(false);
    const taken = turnLib.takeWithState(root, "sess-1", "hook");
    expect(taken?.id).toBe(first.id);
    const state = turnLib.readState(root);
    expect(state).toMatchObject({ state: "working", origin: first.id, sessionId: "sess-1", via: "hook" });
    expect(inboxFiles(root)).toEqual([]);
    expect(listInstructions(root)).toHaveLength(0);
  });
});

describe("T041: untake only puts back what this process took", () => {
  it("TC-FN-405-N1: untake returns false for an instruction that was never taken or whose write throws, and writes no file", () => {
    const waiting = writeInstruction(root, { text: "run the tests", senderUserId: SENDER, senderName: "Andy" });
    const before = inboxFiles(root);
    // The same content as a waiting instruction, but not an object takeOldest returned.
    expect(turnLib.untake({ ...waiting })).toBe(false);
    expect(turnLib.untake(null)).toBe(false);
    expect(inboxFiles(root)).toEqual(before);
    expect(existsSync(stateFile(root))).toBe(false);

    // A real take whose write back throws: false; once the write can succeed it is restored once, then false.
    const taken = turnLib.takeOldest(root);
    expect(taken).not.toBeNull();
    // The Inbox folder replaced by a file: the write back cannot succeed.
    const inbox = join(root, ".wxai", "session-inbox");
    rmSync(inbox, { recursive: true, force: true });
    writeFileSync(inbox, "not a folder");
    expect(turnLib.untake(taken)).toBe(false);
    rmSync(inbox, { force: true });
    mkdirSync(inbox, { recursive: true });
    expect(turnLib.untake(taken)).toBe(true);
    expect(turnLib.untake(taken)).toBe(false);
  });
});

describe("T041: instructionTurn, the turn read shared by both push layers", () => {
  const ORIGIN = "0190aaaa-bbbb-7ccc-8ddd-eeeeffff0000";
  const transcript = (): string => join(root, "missing-transcript.jsonl");

  it("TC-SEC-103: returns the own turn when the state is working with an instruction origin, and leaves the state file unchanged", () => {
    turnLib.writeState(root, { state: "working", origin: ORIGIN, sessionId: "sess-1", via: "hook" });
    const before = readFileSync(stateFile(root), "utf8");
    const got = turnLib.instructionTurn(root, { session_id: "sess-1", transcript_path: transcript() });
    expect(got).not.toBeNull();
    expect(Object.keys(got ?? {}).sort()).toEqual(["own", "turn"]);
    expect(got?.own).toBe(true);
    expect(got?.turn.origin).toBe(ORIGIN);
    expect(readFileSync(stateFile(root), "utf8")).toBe(before);
  });

  it("TC-SEC-103-N1: returns null for an idle state and for a working turn whose origin is local", () => {
    turnLib.writeState(root, { state: "idle", origin: ORIGIN, sessionId: "sess-1" });
    expect(turnLib.instructionTurn(root, { session_id: "sess-1", transcript_path: transcript() })).toBeNull();
    turnLib.writeState(root, { state: "working", origin: "local", sessionId: "sess-1" });
    expect(turnLib.instructionTurn(root, { session_id: "sess-1", transcript_path: transcript() })).toBeNull();
  });
});
// [SCOPE 165 / T041] END
