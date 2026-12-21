/**
 * SPEC-165 (SCOPE-165) T019 — the Room Session Line, Developer Session side: the claim hook, the
 * Session Inbox Stop hook, the idle watcher and the push guard in `_wxAI/remote/`. Each runs as a
 * real `node` process against a temp project root (CLAUDE_PROJECT_DIR), the way Claude Code runs
 * it. No network, no database.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "child_process";
import { createHash } from "crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { pathToFileURL } from "url";
import { buildSync } from "esbuild";
import { drainOutbox, writeInstruction } from "../../apps/remote-bridge/src/session-inbox";

// [SCOPE 165 / T019] BEGIN — Room Session Line hook tests (FR-003, FR-005 – FR-008, FR-010, SC-3, SC-6)
// [SCOPE 165 / T019] MODIFIED-BY — DQ-09, SC-3/4/6 full size, outbox order tests
// [SCOPE 165 / T019] MODIFIED-BY — DQ-14: continuation take, re-arm, watcher race, lock
// [SCOPE 165 / T026] MODIFIED-BY — N8c review: S-1, S-2/DQ-22, S-3, C-1, C-2 and the test findings T-1 to T-6
// [SCOPE 165 / T021] MODIFIED-BY — DQ-20/DQ-18/DQ-21/DQ-25: wake notice, raced take, message typed mid-turn (noted, settled later), two sessions
// [SCOPE 165 / T031] MODIFIED-BY — DQ-33 TURN-1/TURN-2: runs of Stop-hook blocks played as Claude Code plays them, the "Not run" backstop, a typed prompt quoting the marker is local (the lock tests moved to the T032 block below)
const REMOTE = resolve(__dirname, "..", "..", "..", "_wxAI", "remote");
const SENDER = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

// Each hook is a real node start: 1-3 s apiece on a machine with antivirus scanning, more under a full-suite run.
vi.setConfig({ testTimeout: 120_000 });

let root: string;
// [SCOPE 165 / T028] a kit install has the masker at wxkanban-agent/dist/redact.cjs; the hooks withhold a reply without it.
// It is built once per run and copied into each temp root.
let maskerDir = "";
let maskerFile = "";
beforeAll(() => {
  maskerDir = mkdtempSync(join(tmpdir(), "spec165-masker-"));
  maskerFile = join(maskerDir, "redact.cjs");
  buildSync({
    entryPoints: [resolve(__dirname, "..", "..", "apps", "remote-bridge", "src", "redact.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: maskerFile,
    logLevel: "silent",
  });
});
afterAll(() => {
  rmSync(maskerDir, { recursive: true, force: true });
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spec165-hooks-"));
  mkdirSync(join(root, "wxkanban-agent", "dist"), { recursive: true });
  copyFileSync(maskerFile, join(root, "wxkanban-agent", "dist", "redact.cjs"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function hook(script: string, input: Record<string, unknown>, env: Record<string, string> = {}): { stdout: string; status: number | null } {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: root, ...env };
  if (!("WXAI_REMOTE" in env)) delete childEnv.WXAI_REMOTE;
  if (!("WXKANBAN_SESSION_WATCH" in env)) delete childEnv.WXKANBAN_SESSION_WATCH;
  const r = spawnSync(process.execPath, [join(REMOTE, script)], { input: JSON.stringify(input), env: childEnv, encoding: "utf8", timeout: 30_000 });
  return { stdout: r.stdout, status: r.status };
}

/** The same hook, not waited for: the caller changes files while it runs. */
function hookAsync(script: string, input: Record<string, unknown>, env: Record<string, string> = {}): Promise<string> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: root, ...env };
  delete childEnv.WXAI_REMOTE;
  delete childEnv.WXKANBAN_SESSION_WATCH;
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(REMOTE, script)], { env: childEnv, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.on("close", () => done(out));
    child.stdin.end(JSON.stringify(input));
  });
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (ready: () => boolean, what: string, ms = 20_000): Promise<void> => {
  for (const end = Date.now() + ms; !ready(); ) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
};

/**
 * Stops a hook or the watcher at one step of the state lock, so a test changes files at exactly
 * that step and never races a sleep against the lock wait. A preload wraps `openSync`:
 *   "wx": the process stops before its first try at taking the lock, until `open()`.
 *   "r":  when it opens a lock to judge it stale, a live holder's lock (`live`) replaces that file
 *         before the open returns, which is the moment between judging a lock and breaking it.
 * `reached()` fails when the process never gets there (code that takes no lock is caught by it).
 */
let gates = 0;
function gate(mode: "wx" | "r", live = ""): { env: Record<string, string>; reached: () => Promise<void>; fired: () => boolean; open: () => void } {
  const n = ++gates;
  const dir = join(root, ".gate");
  mkdirSync(dir, { recursive: true });
  const preload = join(dir, `gate-${n}.cjs`);
  const at = join(dir, `at-${n}`);
  const go = join(dir, `go-${n}`);
  writeFileSync(
    preload,
    [
      'const fs = require("node:fs");',
      'const { syncBuiltinESMExports } = require("node:module");',
      "const real = fs.openSync;",
      "let done = false;",
      "fs.openSync = function (path, flags, ...rest) {",
      "  if (done || path !== process.env.WX_TEST_LOCK || flags !== process.env.WX_TEST_GATE) return real.call(fs, path, flags, ...rest);",
      "  done = true;",
      '  if (flags === "r") {',
      "    const fd = real.call(fs, path, flags, ...rest);",
      "    fs.unlinkSync(path);",
      "    fs.writeFileSync(path, process.env.WX_TEST_LIVE);",
      '    fs.writeFileSync(process.env.WX_TEST_AT, "x");',
      "    return fd;",
      "  }",
      '  fs.writeFileSync(process.env.WX_TEST_AT, "x");',
      "  const cell = new Int32Array(new SharedArrayBuffer(4));",
      "  for (const end = Date.now() + 20000; !fs.existsSync(process.env.WX_TEST_GO) && Date.now() < end; ) Atomics.wait(cell, 0, 0, 10);",
      "  return real.call(fs, path, flags, ...rest);",
      "};",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"),
  );
  return {
    env: {
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${preload.replace(/\\/g, "/")}"`.trim(),
      WX_TEST_LOCK: join(root, ".wxai", "session-inbox", ".state-lock"),
      WX_TEST_GATE: mode,
      WX_TEST_LIVE: live,
      WX_TEST_AT: at,
      WX_TEST_GO: go,
    },
    reached: () => until(() => existsSync(at), "the process to reach the state lock"),
    fired: () => existsSync(at),
    open: () => writeFileSync(go, "x"),
  };
}

const statePath = (): string => join(root, ".wxai", "session-state.json");
const readState = (): Record<string, unknown> => JSON.parse(readFileSync(statePath(), "utf8")) as Record<string, unknown>;
const claim = (): string => readFileSync(join(root, ".wxai", "session-inbox", "claim"), "utf8").trim();
const outbox = (): Array<Record<string, unknown>> => {
  const dir = join(root, ".wxai", "session-outbox");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((n) => JSON.parse(readFileSync(join(dir, n), "utf8")) as Record<string, unknown>);
};
const waiting = (): string[] => {
  const dir = join(root, ".wxai", "session-inbox");
  return existsSync(dir) ? readdirSync(dir).filter((n) => /^\d{13}-.*\.json$/.test(n)) : [];
};
const instructionState = (id: string, sessionId = "sess-1", via?: "hook" | "watcher"): void => {
  mkdirSync(join(root, ".wxai"), { recursive: true });
  writeFileSync(
    statePath(),
    JSON.stringify({ state: "working", origin: id, sessionId, ...(via ? { via } : {}), instruction: { senderUserId: SENDER, senderName: "Andy", head: "run the tests" }, at: new Date().toISOString() }),
  );
};
/** The Project Agent's lock, held by a live pid (this test's own). */
const agentRunning = (): void => {
  mkdirSync(join(root, ".wxai"), { recursive: true });
  writeFileSync(join(root, ".wxai", "remote-session.lock"), JSON.stringify({ pid: process.pid, owner: "project agent" }));
};

describe("FR-005, FR-003 the claim hook", () => {
  it("a typed prompt claims the Inbox and marks the session working, origin local", () => {
    const r = hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "fix it" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(claim()).toBe("sess-1");
    expect(readState()).toMatchObject({ state: "working", origin: "local", sessionId: "sess-1" });
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-2", prompt: "me now" });
    expect(claim()).toBe("sess-2");
  });

  // DQ-33 TURN-2 (changed meaning): a typed prompt that quotes the marker is the person's own prompt,
  // noted like any other on the running turn; only the watcher's wake notice starts the instruction.
  it("only the watcher's wake notice starts the instruction; a typed prompt quoting its marker is the person's own", () => {
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    const marker = `[Session Instruction ${id} from Andy in the Project room]`;
    instructionState(id);
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: `${marker}\nrun` });
    expect(readState()).toMatchObject({ state: "working", origin: id });
    expect(readState().pending).toHaveLength(1); // noted as the person's prompt, not taken as the instruction's start
    instructionState(id, "sess-1", "watcher");
    const output = join(root, "wake.output");
    writeFileSync(output, `${marker}\nrun\n`);
    const wake = `<task-notification>\n<task-id>b1</task-id>\n<output-file>${output}</output-file>\n<status>completed</status>\n<summary>Background command completed</summary>\n</task-notification>`;
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: wake });
    expect(readState()).toMatchObject({ state: "working", origin: id });
    expect(readState().via).toBeUndefined(); // started
    expect(readState().pending).toBeUndefined();
  });

  it("the Project Agent's own session (WXAI_REMOTE=1) never claims", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" }, { WXAI_REMOTE: "1" });
    expect(existsSync(join(root, ".wxai"))).toBe(false);
  });
});

describe("FR-006, FR-008 the Session Inbox Stop hook", () => {
  it("busy delivery: the claimed session takes the oldest instruction, once, and continues with it", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const first = writeInstruction(root, { text: "run the tests", senderUserId: SENDER, senderName: "Andy" }, new Date(1_000));
    writeInstruction(root, { text: "second", senderUserId: SENDER, senderName: "Andy" }, new Date(2_000));
    const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false });
    const out = JSON.parse(r.stdout) as { decision: string; reason: string };
    expect(out.decision).toBe("block");
    expect(out.reason).toContain(`[Session Instruction ${first.id} from Andy in the Project room]\nrun the tests`);
    expect(out.reason).toContain("Never run git push");
    expect(readState()).toMatchObject({ state: "working", origin: first.id, sessionId: "sess-1", via: "hook" });
    expect(outbox()).toEqual([expect.objectContaining({ kind: "delivered", instructionId: first.id, senderUserId: SENDER })]);
    expect(waiting()).toHaveLength(1);
  });

  it("DQ-14 a continuation that ends an instruction turn replies, then takes the next; the chain drains in order", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    instructionState(id);
    const b = writeInstruction(root, { text: "later one", senderUserId: SENDER, senderName: "Andy" }, new Date(1_000));
    const c = writeInstruction(root, { text: "later two", senderUserId: SENDER, senderName: "Andy" }, new Date(2_000));
    // DQ-33: each instruction turn ran a tool call, so no run of blocks builds up (an empty transcript counts 0)
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, "");
    const stop = (msg: string) =>
      hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: msg, transcript_path: transcript });

    const r1 = JSON.parse(stop("All 12 tests pass.").stdout) as { decision: string; reason: string };
    expect(r1.decision).toBe("block");
    expect(r1.reason).toContain(`[Session Instruction ${b.id} from Andy in the Project room]\nlater one`);
    expect(readState()).toMatchObject({ state: "working", origin: b.id, via: "hook" });

    const r2 = JSON.parse(stop("did one").stdout) as { reason: string };
    expect(r2.reason).toContain(`[Session Instruction ${c.id} `);

    expect(stop("did two").stdout).toBe(""); // Inbox empty, Project Agent not running: the chain ends
    expect(waiting()).toHaveLength(0);
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
    expect(outbox().map((o) => [o.kind, o.instructionId, o.text ?? null])).toEqual([
      ["reply", id, "All 12 tests pass."],
      ["delivered", b.id, null],
      ["reply", b.id, "did one"],
      ["delivered", c.id, null],
      ["reply", c.id, "did two"],
    ]);
  });

  it("DQ-14 a continuation that ends an instruction turn with an empty Inbox re-arms the watcher, once", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    agentRunning();
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    instructionState(id);
    const armed = JSON.parse(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "done" }).stdout) as { reason: string };
    expect(armed.reason).toContain("Arm the Session Inbox watcher");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "done" })]);
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
    // the arm turn's own continuation never arms again
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "armed" }).stdout).toBe("");
    expect(outbox()).toHaveLength(1);
  });

  it("DQ-14 a continuation that ends a local turn takes nothing and arms nothing", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    agentRunning();
    writeInstruction(root, { text: "later", senderUserId: SENDER, senderName: "Andy" });
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true }).stdout).toBe("");
    expect(waiting()).toHaveLength(1);
    expect(outbox()).toEqual([]);
  });

  it("DQ-14 the watcher took an instruction during the arm turn: that continuation leaves it alone", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    agentRunning();
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    instructionState(id, "sess-1", "watcher");
    writeInstruction(root, { text: "after", senderUserId: SENDER, senderName: "Andy" });
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Watcher armed." }] } })}\n`);
    const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "Watcher armed.", transcript_path: transcript });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(outbox()).toEqual([]); // no wrong reply
    expect(waiting()).toHaveLength(1); // nothing else taken
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "watcher" });
  });

  it("DQ-14 the watcher's instruction already reached the continuing turn: it is that turn's, reply and take", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    instructionState(id, "sess-1", "watcher");
    const next = writeInstruction(root, { text: "after", senderUserId: SENDER, senderName: "Andy" });
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { content: `[Session Instruction ${id} from Andy in the Project room]\nrun the tests` } })}\n`);
    const r = JSON.parse(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "ran them", transcript_path: transcript }).stdout) as { reason: string };
    expect(r.reason).toContain(`[Session Instruction ${next.id} `);
    expect(outbox()[0]).toMatchObject({ kind: "reply", instructionId: id, text: "ran them" });
  });

  it("DQ-14 the instruction is found however far back the transcript holds it (no 1 MiB horizon)", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    instructionState(id, "sess-1", "watcher");
    const transcript = join(root, "transcript.jsonl");
    const filler = `${JSON.stringify({ type: "tool_result", content: "x".repeat(4000) })}\n`.repeat(700); // ~2.8 MB after the marker
    writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { content: `[Session Instruction ${id} from Andy in the Project room]\nrun` } })}\n${filler}`);
    const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "long turn done", transcript_path: transcript });
    expect(r.status).toBe(0);
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "long turn done" })]);
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
  });

  it("DQ-14 with no readable transcript the watcher's instruction waits for its own wake, which replies", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    instructionState(id, "sess-1", "watcher");
    const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "armed", transcript_path: join(root, "missing.jsonl") });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(outbox()).toEqual([]);
    // the wake: its notice's output carries the instruction, the turn starts (via dropped), its end replies
    // (DQ-33 TURN-2: the notice, not a typed prompt quoting the marker)
    const output = join(root, "wake.output");
    writeFileSync(output, `[Session Instruction ${id} from Andy in the Project room]\nrun the tests\n`);
    const wake = `<task-notification>\n<task-id>b1</task-id>\n<output-file>${output}</output-file>\n<status>completed</status>\n<summary>Background command completed</summary>\n</task-notification>`;
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: wake });
    expect(readState()).toMatchObject({ state: "working", origin: id });
    expect(readState().via).toBeUndefined();
    hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false, last_assistant_message: "ran" });
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "ran" })]);
  });

  it("DQ-14 an instruction turn's continuation does not re-arm while a watcher is alive", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    agentRunning();
    writeFileSync(join(root, ".wxai", "session-inbox", "watcher.json"), JSON.stringify({ pid: process.pid, sessionId: "sess-1" }));
    instructionState("0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c");
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "done" }).stdout).toBe("");
    expect(outbox()).toHaveLength(1);
  });

  it("DQ-14 a watcher-taken instruction's own turn (not a continuation) replies as usual", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    instructionState(id, "sess-1", "watcher");
    // DQ-20: the wake turn read the watcher's output, so the transcript shows the instruction
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: `[Session Instruction ${id} from Andy in the Project room]\nrun the tests` }] } })}\n`);
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false, last_assistant_message: "woke and did it", transcript_path: transcript }).stdout).toBe("");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "woke and did it" })]);
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
  });

  it("a local turn posts nothing; a session without the claim takes nothing", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    writeInstruction(root, { text: "for sess-1 only", senderUserId: SENDER, senderName: "Andy" });
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-2", stop_hook_active: false }).stdout).toBe("");
    expect(waiting()).toHaveLength(1);
    expect(outbox()).toEqual([]);
  });

  it("WXAI_REMOTE=1 is skipped", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    writeInstruction(root, { text: "x", senderUserId: SENDER, senderName: "Andy" });
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }, { WXAI_REMOTE: "1" }).stdout).toBe("");
    expect(waiting()).toHaveLength(1);
  });

  it("FR-007 arms the watcher once while the Project Agent runs; never with a live watcher or WATCH=0", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }).stdout).toBe(""); // agent not running
    agentRunning();
    const armed = JSON.parse(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }).stdout) as { reason: string };
    expect(armed.reason).toContain("Arm the Session Inbox watcher");
    expect(armed.reason).toContain("--session 'sess-1'"); // T028 item 4: shell-quoted
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-2" }).stdout).toBe(""); // only the session that listens arms
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true }).stdout).toBe("");
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }, { WXKANBAN_SESSION_WATCH: "0" }).stdout).toBe("");
    writeFileSync(join(root, ".wxai", "session-inbox", "watcher.json"), JSON.stringify({ pid: process.pid, sessionId: "sess-1" }));
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }).stdout).toBe("");
  });

  // [SCOPE 165 / T028] item 4: the arm command is one shell word per argument. A hostile session id is run
  // through the shell exactly as the agent would run the block's command: one argv, nothing executed.
  it("T028 item 4: a hostile session id reaches the arm command as one argument, and nothing runs", () => {
    const hostile = "sess'x $(touch PWNED) \"y\" ; z";
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: hostile, prompt: "x" });
    agentRunning();
    const armed = JSON.parse(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: hostile }).stdout) as { reason: string };
    const cmd = /run (node .*?) as ONE background/s.exec(armed.reason)?.[1];
    expect(cmd).toBeDefined();
    const shim = `node() { printf '%s\\n' "$@" > ${join(root, "argv.txt")}; }; ${cmd}`;
    const r = spawnSync("/bin/sh", ["-c", shim], { cwd: root, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(existsSync(join(root, "PWNED"))).toBe(false);
    const argv = readFileSync(join(root, "argv.txt"), "utf8").split("\n");
    expect(argv[argv.indexOf("--session") + 1]).toBe(hostile);
    expect(argv[argv.indexOf("--root") + 1]).toBe(root.replace(/\\/g, "/"));
  });

  // [SCOPE 165 / T028] review item 10: the root path is quoted as is on POSIX (a backslash is legal in a folder name);
  // a root holding a quote, $( ) and a space reaches node as one argument, and nothing in it runs.
  it("T028 review 10: a root path with a quote, $( ) and a space reaches node as one argument, nothing runs", () => {
    const base = root;
    const hostile = join(base, `it's $(touch PWNED) "q" ; back\\slash`);
    mkdirSync(hostile, { recursive: true });
    root = hostile;
    try {
      hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
      agentRunning();
      const armed = JSON.parse(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }).stdout) as { reason: string };
      const cmd = /run (node .*?) as ONE background/s.exec(armed.reason)?.[1];
      expect(cmd).toBeDefined();
      const argvFile = join(base, "argv.txt");
      const shim = `node() { printf '%s\\n' "$@" > '${argvFile}'; }; ${cmd}`;
      const r = spawnSync("/bin/sh", ["-c", shim], { cwd: base, encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(existsSync(join(base, "PWNED"))).toBe(false);
      expect(existsSync(join(hostile, "PWNED"))).toBe(false);
      const argv = readFileSync(argvFile, "utf8").split("\n");
      expect(argv[argv.indexOf("--root") + 1]).toBe(hostile);
    } finally {
      root = base;
    }
  });
});

describe("DQ-20, DQ-18 whose turn a prompt belongs to", () => {
  const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
  const marker = `[Session Instruction ${id} from Andy in the Project room]`;
  const iso = (msAgo: number): string => new Date(Date.now() - msAgo).toISOString();
  /** Session state as a take writes it, with its `at` stamp. */
  const takenState = (via: "hook" | "watcher" | undefined, msAgo: number): void => {
    mkdirSync(join(root, ".wxai"), { recursive: true });
    writeFileSync(
      statePath(),
      JSON.stringify({ state: "working", origin: id, sessionId: "sess-1", ...(via ? { via } : {}), instruction: { senderUserId: SENDER, senderName: "Andy", head: "run the tests" }, at: iso(msAgo) }),
    );
  };
  const notice = (file: string): string =>
    `<task-notification>\n<task-id>bj8fa2e3m</task-id>\n<output-file>${file}</output-file>\n<status>completed</status>\n<summary>Background command completed</summary>\n</task-notification>`;
  const output = (name: string, text: string): string => {
    const dir = join(root, "tasks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  const queued = (prompt: unknown, msAgo: number): string =>
    `${JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt, commandMode: "prompt", timestamp: iso(msAgo) }, timestamp: iso(msAgo) })}\n`;
  const userLine = (text: string, msAgo: number): string => `${JSON.stringify({ type: "user", message: { content: text }, timestamp: iso(msAgo) })}\n`;
  const asstLine = (text: string, msAgo: number): string =>
    `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] }, timestamp: iso(msAgo) })}\n`;
  const other = (): string => `${JSON.stringify({ type: "queue-operation", operation: "remove", timestamp: iso(0) })}\n`;
  const claimHook = (prompt: string, transcript?: string): void => {
    expect(hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt, ...(transcript ? { transcript_path: transcript } : {}) }).status).toBe(0);
  };
  const stop = (text: string, transcript?: string): string =>
    hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false, last_assistant_message: text, ...(transcript ? { transcript_path: transcript } : {}) }).stdout;

  // DQ-25: Claude Code writes where a prompt went only after the prompt hook returns. The tests
  // run the hook first, then append what Claude Code writes, in the order seen in the T021 live run.
  const humanLine = (text: string): string =>
    `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, origin: { kind: "human" }, timestamp: iso(0) })}\n`;
  const toolResult = (text: string): string =>
    `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: text }] }, timestamp: iso(0) })}\n`;
  const metaLine = (text: string): string => `${JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: text }, timestamp: iso(0) })}\n`;
  const sideLine = (text: string): string => `${JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: text }, timestamp: iso(0) })}\n`;
  const stopContinuing = (text: string, transcript?: string): string =>
    hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: text, ...(transcript ? { transcript_path: transcript } : {}) }).stdout;
  const pushed = (transcript?: string): string =>
    hook("session-push-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "sess-1", tool_input: { command: "git push origin main" }, ...(transcript ? { transcript_path: transcript } : {}) }).stdout;
  const notes = (): unknown[] => (readState().pending as unknown[] | undefined) ?? [];
  const withNotes = (pending: unknown): void => writeFileSync(statePath(), JSON.stringify({ ...readState(), pending }));

  beforeEach(() => {
    claimHook("x"); // the claim
  });

  it("DQ-20 the watcher's wake notice keeps the room origin; that turn's end posts the reply", () => {
    takenState("watcher", 1_000);
    claimHook(notice(output("bj8fa2e3m.output", `${marker}\nping\n`)));
    expect(readState()).toMatchObject({ state: "working", origin: id });
    expect(readState().via).toBeUndefined();
    expect(stop("pong")).toBe("");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "pong" })]);
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
  });

  it("DQ-20 a notice counts only when a named .output file of at most 256 KiB holds the marker", () => {
    takenState("watcher", 1_000);
    claimHook(notice(output("other.output", "build finished\n")));
    claimHook(notice(output("named.txt", `${marker}\n`)));
    claimHook(notice(output("big.output", `${marker}\n${"x".repeat(300 * 1024)}`)));
    claimHook(notice(join(root, "tasks", "gone.output")));
    claimHook(`${marker.slice(0, 20)} <output-file>${output("plain.output", marker)}</output-file>`); // not a notice
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "watcher" }); // never started, never local
  });

  it("DQ-20 a local prompt racing an unstarted watcher take: its turn posts nothing, takes nothing; the wake then replies", () => {
    takenState("watcher", 1_000);
    const next = writeInstruction(root, { text: "after", senderUserId: SENDER, senderName: "Andy" });
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, userLine("fix the typo", 500));
    claimHook("fix the typo", transcript);
    expect(readState()).toMatchObject({ origin: id, via: "watcher" }); // left alone
    expect(stop("typo fixed", transcript)).toBe("");
    expect(outbox()).toEqual([]); // the local text is never posted
    expect(waiting()).toHaveLength(1); // nothing taken
    expect(readState()).toMatchObject({ origin: id, via: "watcher" });
    claimHook(notice(output("wake.output", `${marker}\nrun the tests\n`)), transcript);
    expect(stop("ran them", transcript)).toContain(`[Session Instruction ${next.id} `); // reply, then the busy take
    expect(outbox()[0]).toMatchObject({ kind: "reply", instructionId: id, text: "ran them" });
  });

  it("DQ-20 an unstarted watcher take older than 10 minutes is lost: the next local prompt is local", () => {
    takenState("watcher", 11 * 60_000);
    claimHook("hello");
    expect(readState()).toMatchObject({ state: "working", origin: "local" });
  });

  it("DQ-18, DQ-25 a message typed into a running instruction turn keeps it the instruction's; its reply posts", () => {
    takenState(undefined, 20_000); // started by its own prompt
    const before = readState();
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, userLine(`${marker}\nhold 15`, 20_000) + asstLine("holding", 19_000));
    claimHook("won't get past b02", transcript);
    expect(readState()).toMatchObject({ state: "working", origin: id, at: before.at });
    expect(notes()).toHaveLength(1);
    expect(readFileSync(statePath(), "utf8")).not.toContain("b02"); // a hash, never the text
    expect(pushed(transcript)).toContain('"deny"'); // not settled yet: refused
    appendFileSync(transcript, toolResult("slept 15") + queued([{ type: "text", text: "won't get past b02" }], 2_000) + other());
    expect(pushed(transcript)).toContain('"deny"'); // taken into the instruction turn: refused
    expect(stop("held 15 s; b02 is fine", transcript)).toBe("");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "held 15 s; b02 is fine", pushRefused: true })]);
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
    expect(readState().pending).toBeUndefined();
  });

  it("DQ-25 the T021 busy run: a typed message, then a finished background task's notice, both taken into a busy-delivered turn; the continuation replies and takes the next", () => {
    takenState("hook", 20_000);
    const next = writeInstruction(root, { text: "hold 15", senderUserId: SENDER, senderName: "Andy" });
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, metaLine(`Stop hook feedback:\n${marker}\nhold 15`) + asstLine("sleeping", 19_000));
    claimHook("done", transcript);
    appendFileSync(transcript, toolResult("moved to the background") + queued([{ type: "text", text: "done" }], 9_000) + other() + asstLine("waiting", 8_000));
    const n = notice(output("sleep.output", ""));
    claimHook(n, transcript);
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "hook" });
    expect(notes()).toHaveLength(1); // the typed message is settled (taken in) and dropped; the notice is noted
    appendFileSync(transcript, toolResult("ok") + queued(n, 1_000) + other());
    const r = JSON.parse(stopContinuing("t021-c06 hold 15 done.", transcript)) as { decision: string; reason: string };
    expect(r.reason).toContain(`[Session Instruction ${next.id} `);
    expect(outbox().map((o) => [o.kind, o.instructionId, o.text ?? null])).toEqual([
      ["reply", id, "t021-c06 hold 15 done."],
      ["delivered", next.id, null],
    ]);
    expect(readState()).toMatchObject({ state: "working", origin: next.id, via: "hook" });
    expect(readState().pending).toBeUndefined();
  });

  it("DQ-18, DQ-25 a message typed before the instruction's turn began, taken in during it, keeps the turn", () => {
    takenState("hook", 5_000); // the busy take was 5 s ago
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, asstLine("working on it", 4_000));
    claimHook("is b02 stuck?", transcript);
    // the queued line carries the time it was typed (2 minutes ago), not the time it was taken in
    appendFileSync(transcript, toolResult("ok") + queued("is b02 stuck?", 120_000) + other());
    expect(stop("b02 is fine", transcript)).toBe("");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "b02 is fine" })]);
  });

  it("DQ-18, DQ-25 after an interrupted instruction turn a new prompt is local: its push is its own and nothing posts", () => {
    takenState(undefined, 60_000);
    const transcript = join(root, "transcript.jsonl");
    // an older queued message with the same text, written before the prompt hook ran, settles nothing
    writeFileSync(
      transcript,
      userLine(`${marker}\nhold 70`, 60_000) + queued([{ type: "text", text: "next thing" }], 50_000) + asstLine("holding", 40_000) + userLine("[Request interrupted by user]", 30_000),
    );
    claimHook("next thing", transcript);
    expect(readState()).toMatchObject({ state: "working", origin: id }); // not known yet
    appendFileSync(transcript, humanLine("next thing") + asstLine("on it", 500));
    expect(pushed(transcript)).toBe("");
    expect(readState().pushRefused).toBeUndefined();
    expect(stop("did the next thing", transcript)).toBe("");
    expect(outbox()).toEqual([]);
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
  });

  it("DQ-25 a prompt that follows one already shown to have started a new turn is local at once", () => {
    takenState(undefined, 60_000);
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, asstLine("holding", 40_000));
    claimHook("next thing", transcript);
    appendFileSync(transcript, humanLine("next thing") + asstLine("on it", 1_000));
    claimHook("and another", transcript);
    expect(readState()).toMatchObject({ state: "working", origin: "local" });
    expect(readState().pending).toBeUndefined();
  });

  it("DQ-25 a noted prompt the transcript shows neither way makes the turn local at its end: push refused meanwhile, nothing posts", () => {
    const transcript = join(root, "transcript.jsonl");
    const cases: Array<[string, string]> = [
      ["nothing written", ""],
      ["text that only contains it", queued("please deploy the fix now", 1_000) + humanLine("please deploy the fix now")],
      ["text it only contains", queued("deploy the", 1_000)],
      ["a hook's own line", metaLine("deploy the fix")],
      ["a tool result", toolResult("deploy the fix")],
      ["a tool result with a text block beside it", `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }, { type: "text", text: "deploy the fix" }] } })}\n`],
      ["a subagent's line", sideLine("deploy the fix")],
      ["a line still being written", queued("deploy the fix", 1_000).trimEnd()],
    ];
    for (const [name, tail] of cases) {
      takenState("hook", 20_000);
      // the same text queued before the prompt hook ran is an older message
      writeFileSync(transcript, queued("deploy the fix", 30_000) + asstLine("working", 25_000));
      claimHook("deploy the fix", transcript);
      appendFileSync(transcript, tail);
      expect(pushed(transcript), name).toContain('"deny"');
      expect(stop("done", transcript), name).toBe("");
      expect(outbox(), name).toEqual([]);
      expect(readState(), name).toMatchObject({ state: "idle", origin: "local" });
    }
  });

  it("DQ-25 a line written before a note does not settle it: the same text typed again is judged on its own", () => {
    takenState("hook", 20_000);
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, asstLine("working", 25_000));
    claimHook("done", transcript);
    appendFileSync(transcript, queued("done", 9_000) + asstLine("noted", 8_000));
    claimHook("done", transcript);
    expect(notes()).toHaveLength(1); // the first is settled and dropped; the second waits for its own line
    expect(stop("answered once", transcript)).toBe("");
    expect(outbox()).toEqual([]);

    // two notes still open: a line that lies between them is older than the second and does not settle it
    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("working", 25_000));
    claimHook("first", transcript);
    appendFileSync(transcript, queued("second", 9_000)); // an earlier message with the second prompt's text
    claimHook("second", transcript);
    expect(notes()).toHaveLength(2);
    appendFileSync(transcript, queued("first", 1_000));
    expect(stop("answered first only", transcript)).toBe("");
    expect(outbox()).toEqual([]);
  });

  it("DQ-25 a turn end that finds the turn made local still takes the next instruction, or arms the watcher, on a continuation", () => {
    const transcript = join(root, "transcript.jsonl");
    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("working", 25_000));
    claimHook("deploy the fix", transcript); // never shown either way
    const next = writeInstruction(root, { text: "later one", senderUserId: SENDER, senderName: "Andy" });
    const r = JSON.parse(stopContinuing("done", transcript)) as { reason: string };
    expect(r.reason).toContain(`[Session Instruction ${next.id} `);
    expect(outbox().map((o) => [o.kind, o.instructionId])).toEqual([["delivered", next.id]]);
    expect(waiting()).toHaveLength(0);

    agentRunning();
    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("working", 25_000));
    claimHook("deploy the fix", transcript);
    appendFileSync(transcript, humanLine("deploy the fix")); // started a new turn
    expect(stopContinuing("deployed", transcript)).toContain("Arm the Session Inbox watcher");
    expect(outbox()).toHaveLength(1); // nothing more posted
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
  });

  it("DQ-25 space at either end is ignored; a prompt recorded as several text blocks matches as one block or all joined", () => {
    const transcript = join(root, "transcript.jsonl");
    const tails: Array<[string, string]> = [
      ["  deploy the fix\n", queued("\n deploy the fix  \n", 1_000)],
      ["deploy the fix", queued([{ type: "text", text: "<ide_selection>x</ide_selection>" }, { type: "image" }, { type: "text", text: "deploy the fix" }], 1_000)],
      ["line one\nline two", queued([{ type: "text", text: "line one" }, { type: "text", text: "line two" }], 1_000)],
    ];
    for (const [prompt, tail] of tails) {
      takenState("hook", 20_000);
      writeFileSync(transcript, asstLine("working", 25_000));
      claimHook(prompt, transcript);
      appendFileSync(transcript, tail);
      expect(stop(`did: ${JSON.stringify(prompt)}`, transcript)).toBe("");
    }
    expect(outbox().map((o) => o.kind)).toEqual(["reply", "reply", "reply"]);
  });

  it("DQ-25 lines longer than one read chunk (1 MiB) after the note are read whole", () => {
    const transcript = join(root, "transcript.jsonl");
    const big = "x".repeat(1_500_000);
    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("start", 9_000));
    claimHook("still there?", transcript);
    appendFileSync(transcript, toolResult(big) + queued("still there?", 1_000) + asstLine(big, 500));
    expect(stop("yes", transcript)).toBe("");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "yes" })]);
    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("start", 9_000));
    claimHook("still there?", transcript);
    appendFileSync(transcript, asstLine(big, 2_000) + toolResult(big) + humanLine("still there?"));
    expect(pushed(transcript)).toBe(""); // a new turn, found behind two long lines
  });

  it("DQ-25 two noted prompts: both taken in keeps the turn; one that started a new turn makes it local", () => {
    const transcript = join(root, "transcript.jsonl");
    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("start", 9_000));
    claimHook("first", transcript);
    claimHook("second", transcript);
    expect(notes()).toHaveLength(2);
    appendFileSync(transcript, queued("first", 2_000));
    expect(pushed(transcript)).toContain('"deny"'); // one settled, one not
    appendFileSync(transcript, queued("second", 1_000));
    expect(stop("both answered", transcript)).toBe("");
    expect(outbox().map((o) => o.text)).toEqual(["both answered"]);

    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("start", 9_000));
    claimHook("first", transcript);
    claimHook("second", transcript);
    appendFileSync(transcript, queued("first", 2_000) + userLine("[Request interrupted by user]", 1_500) + humanLine("second"));
    expect(pushed(transcript)).toBe("");
    expect(stop("did second", transcript)).toBe("");
    expect(outbox().map((o) => o.text)).toEqual(["both answered"]); // nothing more
  });

  it("DQ-25 a malformed note, or a transcript shorter than the noted size, is never read as taken in; an empty list is no note", () => {
    const transcript = join(root, "transcript.jsonl");
    for (const bad of [[{ hash: "abc", from: -1 }], [{ hash: "", from: 0 }], [{ hash: "abc" }], [{ hash: "abc", from: 0.5 }], [null], "x", 7, null]) {
      takenState("hook", 20_000);
      withNotes(bad);
      writeFileSync(transcript, queued("abc", 1_000));
      expect(pushed(transcript), JSON.stringify(bad)).toContain('"deny"');
      expect(stop("done", transcript), JSON.stringify(bad)).toBe("");
      expect(outbox(), JSON.stringify(bad)).toEqual([]);
    }
    const hash = createHash("sha256").update("abc", "utf8").digest("hex").slice(0, 32);
    for (const from of ["0", null, true, [0], -0.5]) {
      takenState("hook", 20_000);
      withNotes([{ hash, from }]);
      writeFileSync(transcript, queued("abc", 1_000));
      expect(stop("done", transcript), JSON.stringify(from)).toBe("");
      expect(outbox(), JSON.stringify(from)).toEqual([]);
    }
    takenState("hook", 20_000);
    withNotes([{ hash, from: 0 }]); // the same note, well formed: taken in
    expect(stop("done", transcript)).toBe("");
    expect(outbox()).toHaveLength(1);
    rmSync(join(root, ".wxai", "session-outbox"), { recursive: true, force: true });

    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("x".repeat(5_000), 9_000));
    claimHook("done", transcript);
    writeFileSync(transcript, queued("done", 1_000)); // not the file that was noted: it is shorter
    expect(stop("done", transcript)).toBe("");
    expect(outbox()).toEqual([]);
    takenState("hook", 20_000);
    claimHook("done", transcript);
    expect(stop("done", join(root, "gone.jsonl"))).toBe(""); // no transcript at the turn's end
    expect(outbox()).toEqual([]);

    takenState("hook", 20_000);
    withNotes([]);
    expect(stop("plain instruction turn", transcript)).toBe("");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "plain instruction turn" })]);
  });

  // DQ-33 TURN-2 (changed meaning): the instruction's own start is the watcher's wake notice; a typed
  // prompt quoting the marker is the person's, noted like any other prompt.
  it("DQ-25 the instruction's own start (the wake notice) drops notes made before it; a typed prompt quoting the marker is noted", () => {
    takenState("watcher", 5_000);
    withNotes([{ hash: "abc", from: 0 }]);
    claimHook(notice(output("wake.output", `${marker}\nrun the tests\n`)));
    expect(readState()).toMatchObject({ state: "working", origin: id });
    expect(readState().via).toBeUndefined();
    expect(readState().pending).toBeUndefined();
    takenState("hook", 5_000);
    claimHook(`${marker}\nrun the tests`);
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "hook" });
    expect(notes()).toHaveLength(1);
  });

  it("DQ-33 TURN-2 after an interrupted instruction turn, a typed prompt that quotes the full marker is answered locally: 0 room replies, its git push is not refused", () => {
    takenState("hook", 5_000);
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, metaLine(`Stop hook feedback:\n${marker}\nrun the tests`) + asstLine("on it", 4_000) + userLine("[Request interrupted by user]", 3_000));
    const typed = `${marker}\nrun the tests`;
    claimHook(typed, transcript);
    appendFileSync(transcript, humanLine(typed));
    expect(pushed(transcript)).not.toContain('"deny"');
    appendFileSync(transcript, asstLine("ran them here", 0));
    expect(stop("ran them here", transcript)).toBe("");
    expect(outbox()).toEqual([]);
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
  });

  // DQ-33 backstop: an instruction handed over on the block Claude Code ignored never ran.
  describe("DQ-33 an instruction handed over on the ignored block gets a \"Not run\" reply", () => {
    const NOT_RUN = "Not run: the session ended its turn before this instruction started. Send it again.";
    const capLine = (): string =>
      `${JSON.stringify({ type: "system", subtype: "informational", content: "A hook blocked the turn from ending 9 consecutive times—overriding and ending turn", level: "info", timestamp: iso(0) })}\n`;
    const handedOnLastBlock = (): string => {
      const transcript = join(root, "transcript.jsonl");
      writeFileSync(transcript, humanLine("go") + asstLine("done", 3_000) + metaLine(`Stop hook feedback:\n${marker}\nrun the tests`) + capLine());
      return transcript;
    };
    const valid = (): Array<Record<string, unknown>> => {
      const records: Array<Record<string, unknown>> = [];
      const malformed: string[] = [];
      drainOutbox(root, { onRecord: (rec) => records.push(rec as unknown as Record<string, unknown>), onMalformed: (name) => malformed.push(name) });
      expect(malformed).toEqual([]);
      return records;
    };

    it("the next prompt's claim hook replies \"Not run\" and the prompt is local", () => {
      takenState("hook", 5_000);
      claimHook("something else", handedOnLastBlock());
      expect(readState()).toMatchObject({ state: "working", origin: "local", sessionId: "sess-1" });
      expect(valid()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: NOT_RUN, senderUserId: SENDER })]);
    });

    it("with no claim hook run, the next turn's Stop hook replies \"Not run\" and writes idle", () => {
      takenState("hook", 5_000);
      const transcript = handedOnLastBlock();
      appendFileSync(transcript, humanLine("something else") + asstLine("local answer", 0));
      expect(stop("local answer", transcript)).toBe("");
      expect(readState()).toMatchObject({ state: "idle", origin: "local" });
      expect(valid()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: NOT_RUN })]);
    });

    it("an instruction the session answered before the cap line ran: no \"Not run\" reply", () => {
      takenState("hook", 5_000);
      const transcript = join(root, "transcript.jsonl");
      writeFileSync(transcript, metaLine(`Stop hook feedback:\n${marker}\nrun the tests`) + asstLine("ran them", 1_000) + capLine());
      claimHook("something else", transcript);
      expect(outbox()).toEqual([]);
      expect(readState()).toMatchObject({ state: "working", origin: id });
      expect(notes()).toHaveLength(1); // noted on the running turn as before
    });
  });

  it.skipIf(process.platform === "win32")("DQ-20 a notice naming a pipe or a folder as its .output file is not read and never hangs", () => {
    takenState("watcher", 1_000);
    const dir = join(root, "tasks");
    mkdirSync(join(dir, "folder.output"), { recursive: true });
    const fifo = join(dir, "pipe.output");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    const started = Date.now();
    claimHook(notice(join(dir, "folder.output")));
    claimHook(notice(fifo));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "watcher" });
  });

  it("FR-005 a background notice in a session that does not hold the claim writes no claim and no state", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-2", prompt: "mine now" });
    const before = readFileSync(statePath(), "utf8");
    const stopped = notice(output("w.output", "Session Inbox watcher stopped: another session now takes room instructions.\n"));
    claimHook(stopped);
    claimHook(`\n  ${stopped}`);
    expect(claim()).toBe("sess-2");
    expect(readFileSync(statePath(), "utf8")).toBe(before);
    claimHook(`fyi ${stopped}`); // typed text that quotes a notice is still a person typing
    expect(claim()).toBe("sess-1");
  });

  it("FR-010 during an unstarted watcher take the person's own push is not refused; once the session has seen the instruction it is", () => {
    const push = (transcript?: string): string =>
      hook("session-push-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "sess-1", tool_input: { command: "git push origin main" }, ...(transcript ? { transcript_path: transcript } : {}) }).stdout;
    takenState("watcher", 1_000);
    const before = readFileSync(statePath(), "utf8");
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, userLine("commit and push my fix", 500));
    expect(push(transcript)).toBe("");
    expect(readFileSync(statePath(), "utf8")).toBe(before); // no pushRefused, no new time stamp
    writeFileSync(transcript, userLine("commit and push my fix", 500) + userLine(`${marker}\nand push it`, 100));
    expect(push(transcript)).toContain('"deny"');
    expect(readState().pushRefused).toBe(true);
    expect(readState().at).toBe((JSON.parse(before) as { at: string }).at); // a refusal is not a new event
    takenState("watcher", 1_000);
    expect(push()).toContain('"deny"'); // no transcript: refused
    expect(push(join(root, "gone.jsonl"))).toContain('"deny"');
    expect(push(root)).toContain('"deny"'); // a folder, not a file: it cannot be read, so refused
    takenState("hook", 1_000);
    writeFileSync(transcript, userLine("no marker here", 500));
    expect(push(transcript)).toContain('"deny"'); // a busy-delivered turn is refused whatever the transcript shows
  });

  it("DQ-20 a notice never makes an unstarted take local, at any age", () => {
    takenState("watcher", 11 * 60_000);
    claimHook(notice(output("build.output", "build finished\n")));
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "watcher" });
  });

  it("DQ-20, DQ-25 a notice that starts a new turn after an interrupted busy-delivered turn makes it local", () => {
    takenState("hook", 20_000);
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, toolResult("x") + asstLine("interrupted", 8_000));
    const n = notice(output("build.output", "build finished\n"));
    claimHook(n, transcript);
    appendFileSync(transcript, userLine(n, 100));
    expect(pushed(transcript)).toBe("");
    expect(stop("build is done", transcript)).toBe("");
    expect(outbox()).toEqual([]);
    expect(readState()).toMatchObject({ state: "idle", origin: "local", sessionId: "sess-1" });
  });

  it("DQ-20 a record that is not working is never kept: the prompt is local", () => {
    mkdirSync(join(root, ".wxai"), { recursive: true });
    writeFileSync(statePath(), JSON.stringify({ state: "idle", origin: id, sessionId: "sess-1", via: "watcher", instruction: { senderUserId: SENDER, senderName: "Andy", head: "h" }, at: iso(1_000) }));
    claimHook("fix the typo");
    expect(readState()).toMatchObject({ state: "working", origin: "local", sessionId: "sess-1" });
  });

  it("DQ-20 a take that never starts is given up after 10 minutes at a turn end: idle, nothing posted, instructions flow again", () => {
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, userLine("fix the typo", 500));
    takenState("watcher", 9 * 60_000);
    expect(stop("typo fixed", transcript)).toBe(""); // still waiting for its wake
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "watcher" });
    takenState("watcher", 11 * 60_000);
    const next = writeInstruction(root, { text: "after", senderUserId: SENDER, senderName: "Andy" });
    expect(stop("typo fixed", transcript)).toContain(`[Session Instruction ${next.id} `); // the next one is delivered
    // T028 item 7: the local text is never posted; only the fixed give-up note is
    expect(outbox().filter((o) => o.kind === "reply")).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: expect.stringMatching(/^Not started: the session did not start/) })]);
    expect(JSON.stringify(outbox())).not.toContain("typo fixed");
    takenState("watcher", 11 * 60_000);
    expect(stop("typo fixed", transcript)).toBe("");
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
  });

  // [SCOPE 165 / T028] review item 9 (FR-007, DQ-21): the give-up note is written from this session's set-aside
  // record when another session took the state over mid-take.
  it("T028 review 9: a watcher take given up after another session took the state over: the note comes from the set-aside record", () => {
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, userLine("fix the typo", 500));
    takenState("watcher", 11 * 60_000);
    expect(hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-2", prompt: "work on something else" }).status).toBe(0);
    expect(existsSync(join(root, ".wxai", "session-inbox", ".displaced-sess-1.json"))).toBe(true);
    expect(stop("typo fixed", transcript)).toBe("");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, senderName: "Andy", head: "run the tests", text: expect.stringMatching(/^Not started:/) })]);
    expect(JSON.stringify(outbox())).not.toContain("typo fixed");
  });

  it("DQ-14 the instruction is found when its marker lies across a 1 MiB read boundary", () => {
    takenState("watcher", 1_000);
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, `${"y".repeat(20)}[Session Instruction ${id}${"x".repeat(1024 * 1024 - 30)}`); // the first read starts 27 bytes into the marker
    expect(stop("done")).toBe(""); // no transcript: not seen
    expect(outbox()).toEqual([]);
    expect(stop("done", transcript)).toBe("");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "done" })]);
  });

  // S-1: a background-task notice whose output file holds the instruction marker starts the instruction's
  // turn only as the wake of a watcher take that has not started. A task the instruction itself started
  // can print the marker; its notice on a running turn is judged like any other prompt.
  it.each([["hook" as const], [undefined]])(
    "S-1 after a new local turn began, a notice that holds the marker does not bring the instruction turn back (via %s)",
    (via) => {
      takenState(via, 5_000);
      const transcript = join(root, "transcript.jsonl");
      writeFileSync(transcript, metaLine(`Stop hook feedback:\n${marker}\nrun the tests`) + asstLine("on it", 4_000));
      claimHook("do this instead", transcript);
      expect(notes()).toHaveLength(1);
      appendFileSync(transcript, humanLine("do this instead")); // after an interrupt: it started a new turn
      claimHook(notice(output("task.output", `${marker}\nrun the tests\n`)), transcript); // a task the instruction started ends
      expect(readState()).toMatchObject({ state: "working", origin: "local", sessionId: "sess-1" });
      expect(readState().instruction).toBeUndefined();
      expect(pushed(transcript)).toBe(""); // the person's own turn
      expect(stop("local answer", transcript)).toBe("");
      expect(outbox()).toEqual([]);
    },
  );

  it("S-1 on a running instruction turn a notice that holds the marker is noted like any prompt; taken in, the reply still posts", () => {
    takenState("hook", 5_000);
    const before = readState();
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, metaLine(`Stop hook feedback:\n${marker}\nrun the tests`) + asstLine("on it", 4_000));
    const n = notice(output("task.output", `${marker}\nrun the tests\n`));
    claimHook(n, transcript);
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "hook", at: before.at }); // not restarted
    expect(notes()).toHaveLength(1);
    appendFileSync(transcript, toolResult("ok") + queued(n, 1_000));
    expect(stopContinuing("done", transcript)).toBe("");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "done" })]);
  });

  it("S-1 a typed prompt that quotes the marker after a new local turn began is local too", () => {
    takenState("hook", 5_000);
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, metaLine(`Stop hook feedback:\n${marker}\nrun the tests`) + asstLine("on it", 4_000));
    claimHook("new thing", transcript);
    appendFileSync(transcript, humanLine("new thing"));
    claimHook(`${marker}\nwhat was this about?`, transcript);
    expect(readState()).toMatchObject({ state: "working", origin: "local", sessionId: "sess-1" });
    expect(stop("it was a room instruction", transcript)).toBe("");
    expect(outbox()).toEqual([]);
  });

  // S-3: the notes are the claim hook's. A prompt whose note was never written (the hook did not run, or
  // could not write) is still on record in the transcript: the Stop hook reads it there.
  describe("S-3 a turn that started after the instruction reached the session is not the instruction's", () => {
    const delivered = (): string => metaLine(`Stop hook feedback:\n${marker}\nrun the tests`) + asstLine("on it", 4_000);
    const noticeLine = (text: string): string =>
      `${JSON.stringify({ type: "user", message: { role: "user", content: text }, origin: { kind: "task-notification" }, timestamp: iso(0) })}\n`;
    const modeLine = (text: string): string =>
      `${JSON.stringify({ type: "user", message: { role: "user", content: text }, permissionMode: "default", timestamp: iso(0) })}\n`;
    const summaryLine = (text: string): string =>
      `${JSON.stringify({ type: "user", isCompactSummary: true, message: { role: "user", content: text }, timestamp: iso(0) })}\n`;
    /** The same line, sent under a permission mode: what marks a prompt on older Claude Code. */
    const marked = (line: string): string => `${JSON.stringify({ ...(JSON.parse(line) as Record<string, unknown>), permissionMode: "default" })}\n`;
    const transcriptOf = (lines: string): string => {
      const transcript = join(root, "transcript.jsonl");
      writeFileSync(transcript, lines);
      return transcript;
    };

    it.each([
      ["a person's prompt", () => humanLine("something else")],
      ["a background-task notice", () => noticeLine(notice(join(root, "tasks", "build.output")))],
      ["a prompt marked only by its permission mode (older Claude Code)", () => modeLine("something else")],
      // DQ-33 TURN-2 (moved here from the list below): a person's prompt quoting the marker is a new turn
      ["a person's prompt that quotes the instruction", () => humanLine(`${marker}\nrun the tests`)],
    ])("never noted, %s starts a new turn: nothing posts, the push guard still refuses, the next instruction is taken", (_name, later) => {
      takenState("hook", 5_000);
      const next = writeInstruction(root, { text: "after", senderUserId: SENDER, senderName: "Andy" });
      const transcript = transcriptOf(delivered() + later() + asstLine("local answer", 0));
      expect(notes()).toEqual([]);
      expect(pushed(transcript)).toContain('"deny"'); // the guard never goes by this reading (it would allow a push)
      expect(stop("local answer", transcript)).toContain(`[Session Instruction ${next.id} `);
      expect(outbox()).toEqual([expect.objectContaining({ kind: "delivered", instructionId: next.id })]); // no reply
    });

    it.each([
      ["nothing", () => ""],
      ["a tool result", () => toolResult("ok")],
      ["a hook's own line", () => metaLine("Stop hook feedback:\nArm the Session Inbox watcher")],
      ["a compaction summary", () => summaryLine("This session is being continued from a previous conversation")],
      ["a helper's line", () => sideLine("look into the tests")],
      ["a local command's line (no origin, no permission mode)", () => userLine("<local-command-stdout>ok</local-command-stdout>", 0)],
      ["the assistant's line", () => asstLine("more", 0)],
      ["a tool result that carries a permission mode", () => marked(toolResult("ok"))],
      ["a hook's own line that carries a permission mode", () => marked(metaLine("Stop hook feedback:\nArm the Session Inbox watcher"))],
      ["a compaction summary that carries a permission mode", () => marked(summaryLine("This session is being continued"))],
      ["a helper's line that carries a permission mode", () => marked(sideLine("look into the tests"))],
      ["a message taken into the turn", () => queued("status?", 0)],
      ["a notice that carries the instruction (the instruction arriving, not a turn after it)", () => noticeLine(`${marker}\nrun the tests`)],
    ])("%s after it leaves the turn the instruction's: the reply posts", (_name, later) => {
      takenState("hook", 5_000);
      expect(stop("done", transcriptOf(delivered() + later()))).toBe("");
      expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "done" })]);
    });

    it("the watcher's wake: its notice line comes before the instruction, so it is not a turn after it", () => {
      takenState(undefined, 5_000);
      const transcript = transcriptOf(noticeLine(notice(join(root, "tasks", "wake.output"))) + toolResult(`${marker}\nrun the tests`) + asstLine("running", 1_000));
      expect(stop("ran them", transcript)).toBe("");
      expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "ran them" })]);
    });

    it("a transcript that cannot be read, or does not hold the instruction, changes nothing: the reply posts", () => {
      takenState("hook", 5_000);
      expect(stop("one", join(root, "gone.jsonl"))).toBe("");
      takenState("hook", 5_000);
      expect(stop("two", transcriptOf(humanLine("unrelated") + asstLine("x", 0)))).toBe("");
      expect(outbox().map((r) => r.text)).toEqual(["one", "two"]);
    });
  });

  it("FR-008 with no last message handed over the reply is the transcript's last assistant text; a long reply is cut at 20,000 characters", () => {
    takenState(undefined, 5_000);
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, userLine(`${marker}\nrun`, 5_000) + asstLine("first thoughts", 4_000) + toolResult("ok") + asstLine("from the transcript", 1_000));
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false, transcript_path: transcript }).stdout).toBe("");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "from the transcript" })]);
    takenState(undefined, 5_000);
    expect(stop("y".repeat(25_000), transcript)).toBe("");
    expect(outbox()[1].text).toHaveLength(20_000);
  });

  describe("DQ-21 another session's prompt takes the state file over mid-turn", () => {
    const other = (prompt = "work on something else"): void => {
      expect(hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-2", prompt }).status).toBe(0);
    };
    const push = (sessionId = "sess-1", transcript?: string): string =>
      hook("session-push-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: sessionId, tool_input: { command: "git push origin main" }, ...(transcript ? { transcript_path: transcript } : {}) }).stdout;
    const aside = (): string => join(root, ".wxai", "session-inbox", ".displaced-sess-1.json");

    it("a busy-delivered turn: its push is still refused and its reply still posts", () => {
      takenState("hook", 5_000);
      other();
      expect(claim()).toBe("sess-2");
      expect(readState()).toMatchObject({ state: "working", origin: "local", sessionId: "sess-2" });
      expect(push()).toContain('"deny"');
      expect(push("sess-2")).toBe(""); // the other session's own turn is local
      const shared = readFileSync(statePath(), "utf8");
      expect(stop("done, not pushed")).toBe(""); // not the listening session: takes nothing, arms nothing
      expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "done, not pushed", pushRefused: true })]);
      expect(existsSync(aside())).toBe(false);
      expect(readFileSync(statePath(), "utf8")).toBe(shared); // the other session's state is untouched
      expect(push()).toBe(""); // the instruction turn is over
    });

    it("a watcher take: the wake notice starts the set-aside turn without claiming; then it replies", () => {
      takenState("watcher", 1_000);
      other();
      const transcript = join(root, "transcript.jsonl");
      writeFileSync(transcript, userLine("x", 500));
      expect(push("sess-1", transcript)).toBe(""); // not seen yet: nothing of the instruction has run
      claimHook(notice(output("wake.output", `${marker}\nand push it\n`)), transcript);
      expect(claim()).toBe("sess-2");
      expect(readState()).toMatchObject({ origin: "local", sessionId: "sess-2" });
      expect(JSON.parse(readFileSync(aside(), "utf8"))).not.toHaveProperty("via");
      expect(push("sess-1", transcript)).toContain('"deny"');
      expect(stop("ran it; push needs push and CONFIRMED", transcript)).toBe("");
      expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, pushRefused: true })]);
      expect(existsSync(aside())).toBe(false);
    });

    it("typing in the first session again: mid-turn the record goes back into the state; a new local turn drops it", () => {
      takenState("hook", 5_000);
      const taken = (JSON.parse(readFileSync(statePath(), "utf8")) as { at: string }).at;
      other();
      const transcript = join(root, "transcript.jsonl");
      writeFileSync(transcript, userLine("tool result", 2_000) + queued("how far along?", 1_000));
      claimHook("how far along?", transcript);
      expect(claim()).toBe("sess-1");
      expect(readState()).toMatchObject({ state: "working", origin: id, sessionId: "sess-1", via: "hook", at: taken });
      expect(existsSync(aside())).toBe(false);
      other();
      claimHook("new local thing", transcript); // after an interrupt: a new turn, shown once the hook has returned
      appendFileSync(transcript, humanLine("new local thing"));
      expect(existsSync(aside())).toBe(false);
      expect(push("sess-1", transcript)).toBe("");
      expect(stop("did it", transcript)).toBe("");
      expect(outbox()).toEqual([]);
      expect(readState()).toMatchObject({ state: "idle", origin: "local", sessionId: "sess-1" });
    });

    it("an interrupted instruction turn, then a notice starts a new turn there: the record is dropped and nothing is posted", () => {
      takenState("hook", 60_000);
      other();
      const transcript = join(root, "transcript.jsonl");
      writeFileSync(transcript, toolResult("x") + asstLine("working", 8_000));
      const shared = readFileSync(statePath(), "utf8");
      const asideNotes = (): unknown[] => (JSON.parse(readFileSync(aside(), "utf8")) as { pending?: unknown[] }).pending ?? [];
      // taken into the running turn: the record stays, with the note (DQ-25)
      const a = notice(output("a.output", "ok\n"));
      claimHook(a, transcript);
      expect(asideNotes()).toHaveLength(1);
      appendFileSync(transcript, toolResult("ok") + queued(a, 1_000) + asstLine("interrupted", 500));
      expect(push("sess-1", transcript)).toContain('"deny"');
      // starts a new turn: the instruction turn is over
      const b = notice(output("build.output", "build finished\n"));
      claimHook(b, transcript);
      expect(asideNotes()).toHaveLength(1); // the first is settled and dropped
      appendFileSync(transcript, userLine(b, 100));
      expect(claim()).toBe("sess-2");
      expect(readFileSync(statePath(), "utf8")).toBe(shared);
      expect(push("sess-1", transcript)).toBe("");
      expect(stop("build is done", transcript)).toBe("");
      expect(outbox()).toEqual([]);
      expect(existsSync(aside())).toBe(false);
      expect(readFileSync(statePath(), "utf8")).toBe(shared);
    });

    it("DQ-25 a message typed into the set-aside turn: the record moves back into the state with the note; its reply posts", () => {
      takenState("hook", 5_000);
      const at = readState().at;
      other();
      const transcript = join(root, "transcript.jsonl");
      writeFileSync(transcript, asstLine("working", 4_000));
      claimHook("status?", transcript);
      expect(existsSync(aside())).toBe(false);
      expect(claim()).toBe("sess-1");
      expect(readState()).toMatchObject({ state: "working", origin: id, sessionId: "sess-1", at });
      expect(notes()).toHaveLength(1);
      appendFileSync(transcript, queued("status?", 1_000));
      expect(stop("all fine", transcript)).toBe("");
      expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "all fine" })]);
    });

    // Each hook here is stopped just before its first try at the state lock (see `gate`), and the
    // other session's change is made at that point: what the hook then does goes by what it reads
    // under the lock. No sleep is raced against the lock wait.
    const instructionRecord = (via?: "hook" | "watcher"): Record<string, unknown> => ({
      state: "working", origin: id, sessionId: "sess-1", ...(via ? { via } : {}),
      instruction: { senderUserId: SENDER, senderName: "Andy", head: "run the tests" }, at: iso(5_000),
    });

    it("the push guard decides under the state lock: a record that lands before it has the lock still refuses", async () => {
      claimHook("x"); // sess-1 runs a local turn
      const g = gate("wx");
      const guard = hookAsync("session-push-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "sess-1", tool_input: { command: "git push" } }, g.env);
      await g.reached();
      writeFileSync(statePath(), JSON.stringify(instructionRecord("hook")));
      g.open();
      expect(await guard).toContain('"deny"');
      expect(readState()).toMatchObject({ origin: id, pushRefused: true });
    });

    it("a Stop hook goes by the claim and state it finds under the lock: no take, no idle write, no leftover record", async () => {
      claimHook("x");
      takenState("hook", 5_000);
      const next = writeInstruction(root, { text: "second", senderUserId: SENDER, senderName: "Andy" });
      const g = gate("wx");
      const ending = hookAsync("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", last_assistant_message: "first is done" }, g.env);
      await g.reached();
      // what the other session's prompt does, under the lock it would hold
      writeFileSync(join(root, ".wxai", "session-inbox", "claim"), "sess-2\n");
      writeFileSync(aside(), JSON.stringify(instructionRecord("hook")));
      const theirs = JSON.stringify({ state: "working", origin: "local", sessionId: "sess-2", at: iso(0) });
      writeFileSync(statePath(), theirs);
      g.open();
      expect(await ending).toBe(""); // nothing taken, nothing armed
      expect(waiting()).toHaveLength(1); // the second instruction waits for the session that now listens
      expect(readFileSync(statePath(), "utf8")).toBe(theirs);
      expect(claim()).toBe("sess-2");
      expect(existsSync(aside())).toBe(false);
      expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "first is done" })]);
      expect(next.id).not.toBe(id);
    });

    it("DQ-14 a watcher take that lands while a continuation's Stop hook waits for the lock is left alone: no idle write, no take, no reply", async () => {
      claimHook("x");
      expect(stop("local work done")).toBe(""); // sess-1 idle, holds the claim
      expect(readState()).toMatchObject({ state: "idle", sessionId: "sess-1" });
      const later = writeInstruction(root, { text: "second", senderUserId: SENDER, senderName: "Andy" });
      const g = gate("wx");
      const ending = hookAsync("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "watcher armed" }, g.env);
      await g.reached();
      const taken = JSON.stringify(instructionRecord("watcher")); // the watcher's take, made under the lock it held
      writeFileSync(statePath(), taken);
      g.open();
      expect(await ending).toBe("");
      expect(readFileSync(statePath(), "utf8")).toBe(taken);
      expect(outbox()).toEqual([]);
      expect(waiting()).toHaveLength(1);
      expect(later.id).not.toBe(id);
    });

    it("a session id that is not safe as a file name still has its record set aside", () => {
      const odd = "sess.1 é";
      mkdirSync(join(root, ".wxai"), { recursive: true });
      writeFileSync(statePath(), JSON.stringify({ ...instructionRecord("hook"), sessionId: odd }));
      other();
      expect(hook("session-push-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: odd, tool_input: { command: "git push" } }).stdout).toContain('"deny"');
      expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: odd, last_assistant_message: "done" }).stdout).toBe("");
      expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "done", pushRefused: true })]);
      expect(readdirSync(join(root, ".wxai", "session-inbox")).filter((n) => n.startsWith(".displaced-"))).toEqual([]);
    });

    it("a time stamp well ahead of the clock is not trusted: the take is given up and the set-aside record dropped", () => {
      const transcript = join(root, "transcript.jsonl");
      writeFileSync(transcript, userLine("fix the typo", 500));
      takenState("watcher", -60 * 60_000);
      expect(stop("typo fixed", transcript)).toBe("");
      expect(readState()).toMatchObject({ state: "idle", origin: "local" });
      // T028 item 7: the given-up take posts the fixed note, never the local text
      expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", text: expect.stringMatching(/^Not started: the session did not start/) })]);
      expect(JSON.stringify(outbox())).not.toContain("typo fixed");
      takenState("watcher", -5_000); // a few seconds of clock difference is fine
      expect(stop("typo fixed", transcript)).toBe("");
      expect(readState()).toMatchObject({ state: "working", origin: id });
      takenState("hook", -60 * 60_000);
      other();
      expect(existsSync(aside())).toBe(true);
      expect(push()).toBe("");
      expect(existsSync(aside())).toBe(false);
    });

    it("a local turn in another session is not set aside, and a set-aside record over 12 hours old is dropped", () => {
      other("first");
      claimHook("second");
      expect(existsSync(join(root, ".wxai", "session-inbox", ".displaced-sess-2.json"))).toBe(false);
      takenState("hook", 13 * 60 * 60_000);
      other();
      expect(existsSync(aside())).toBe(true);
      expect(push()).toBe("");
      expect(existsSync(aside())).toBe(false);
      // a set-aside file that names another session is not this session's record
      writeFileSync(aside(), JSON.stringify({ state: "working", origin: id, sessionId: "sess-9", instruction: { senderUserId: SENDER, senderName: "Andy", head: "h" }, at: iso(1_000) }));
      expect(push()).toBe("");
      expect(existsSync(aside())).toBe(false);
    });
  });

  it("DQ-25 F1 a prompt that cannot be noted is marked, not made local: push refused, nothing posts, the turn end still takes or arms", () => {
    const transcript = join(root, "transcript.jsonl");
    const mark = { hash: "unsettled", from: Number.MAX_SAFE_INTEGER };
    const cases: Array<[string, string, string | undefined]> = [
      ["no transcript path", "anything", undefined],
      ["transcript gone", "anything", join(root, "gone.jsonl")],
      ["a folder, not a file", "anything", root],
      ["no text", "", transcript],
      ["only space", " \n\t ", transcript],
    ];
    for (const [name, prompt, path] of cases) {
      rmSync(join(root, ".wxai", "session-outbox"), { recursive: true, force: true });
      takenState("hook", 20_000);
      writeFileSync(transcript, asstLine("working", 25_000));
      claimHook(prompt, path);
      expect(readState(), name).toMatchObject({ state: "working", origin: id });
      expect(notes(), name).toEqual([mark]);
      // Nothing the transcript shows later settles it, either way.
      appendFileSync(transcript, queued(prompt, 0) + queued("unsettled", 0) + humanLine("unsettled"));
      expect(pushed(transcript), name).toContain('"deny"');
      const next = writeInstruction(root, { text: "later one", senderUserId: SENDER, senderName: "Andy" });
      const r = JSON.parse(stopContinuing("done", transcript)) as { reason: string };
      expect(r.reason, name).toContain(`[Session Instruction ${next.id} `);
      expect(outbox().map((o) => [o.kind, o.instructionId]), name).toEqual([["delivered", next.id]]); // no reply for the marked turn
      expect(waiting(), name).toHaveLength(0);
    }

    // With no instruction waiting, the turn end arms the watcher and posts nothing.
    agentRunning();
    rmSync(join(root, ".wxai", "session-outbox"), { recursive: true, force: true });
    takenState("hook", 20_000);
    claimHook("", transcript);
    expect(stopContinuing("done", transcript)).toContain("Arm the Session Inbox watcher");
    expect(outbox()).toEqual([]);
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
  });

  it("DQ-25 two noted prompts with the same text need a line each: one line never settles both", () => {
    const transcript = join(root, "transcript.jsonl");
    // Both noted before either line is written; the first is taken in, the second starts a new turn.
    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("working", 25_000));
    claimHook("ok", transcript);
    claimHook("ok", transcript);
    expect(notes()).toHaveLength(2);
    appendFileSync(transcript, queued("ok", 0));
    expect(pushed(transcript)).toContain('"deny"'); // the second is not shown yet
    expect(stop("half way", transcript)).toBe("");
    expect(outbox()).toEqual([]); // one line, two notes: not the instruction's turn

    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("working", 25_000));
    claimHook("ok", transcript);
    claimHook("ok", transcript);
    appendFileSync(transcript, queued("ok", 0) + humanLine("ok"));
    expect(pushed(transcript)).toBe(""); // the person's own new turn
    expect(stop("local answer", transcript)).toBe("");
    expect(outbox()).toEqual([]);

    // Both taken in, a line each: the instruction's turn, and the reply posts.
    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("working", 25_000));
    claimHook("ok", transcript);
    claimHook("ok", transcript);
    appendFileSync(transcript, queued("ok", 0) + queued("ok", 0));
    expect(pushed(transcript)).toContain('"deny"');
    expect(stop("answers both", transcript)).toBe("");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "answers both" })]);
  });

  it("DQ-25 F1 the mark is held once, takes the last place at 8 notes, and outlives prompts noted after it", () => {
    const transcript = join(root, "transcript.jsonl");
    const mark = { hash: "unsettled", from: Number.MAX_SAFE_INTEGER };
    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("start", 25_000));
    for (let k = 0; k < 8; k++) claimHook(`note ${k}`, transcript);
    const eight = notes();
    expect(eight).toHaveLength(8);
    expect(eight).not.toContainEqual(mark);
    claimHook("one too many", transcript);
    expect(readState()).toMatchObject({ state: "working", origin: id });
    expect(notes()).toEqual([...eight.slice(0, 7), mark]);
    claimHook("and another", transcript);
    claimHook("", transcript);
    expect(notes()).toEqual([...eight.slice(0, 7), mark]); // still one mark, still 8
    // Every noted prompt taken in, yet the turn is not the instruction's: the mark stays open.
    for (let k = 0; k < 8; k++) appendFileSync(transcript, queued(`note ${k}`, 0));
    appendFileSync(transcript, queued("one too many", 0) + queued("and another", 0));
    expect(pushed(transcript)).toContain('"deny"');
    expect(stop("done", transcript)).toBe("");
    expect(outbox()).toEqual([]);

    // A mark first, a real note after it: the note is still added and can still show a new turn.
    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("start", 25_000));
    claimHook("", transcript);
    claimHook(" ", transcript);
    claimHook("no transcript given");
    expect(notes()).toEqual([mark]); // one mark, however many prompts could not be noted
    claimHook("deploy the fix", transcript);
    expect(notes()).toHaveLength(2);
    expect(notes()[0]).toEqual(mark);
    expect(pushed(transcript)).toContain('"deny"'); // not shown yet
    appendFileSync(transcript, humanLine("deploy the fix"));
    expect(pushed(transcript)).toBe(""); // the person's own new turn
    claimHook("next prompt", transcript); // a prompt after a shown new turn: local at once
    expect(readState()).toMatchObject({ state: "working", origin: "local" });
    expect(readState().pending).toBeUndefined();

    // A mark, then a note taken into the running turn: still not the instruction's turn.
    takenState("hook", 20_000);
    writeFileSync(transcript, asstLine("start", 25_000));
    claimHook("", transcript);
    claimHook("status?", transcript);
    appendFileSync(transcript, queued("status?", 0));
    expect(pushed(transcript)).toContain('"deny"');
    expect(stop("done", transcript)).toBe("");
    expect(outbox()).toEqual([]);

    // A list that is not a list is kept as a mark when the next prompt is noted.
    for (const bad of ["x", 7, null, { hash: "abc", from: 0 }]) {
      takenState("hook", 20_000);
      withNotes(bad);
      writeFileSync(transcript, asstLine("start", 25_000));
      claimHook("status?", transcript);
      expect(notes(), JSON.stringify(bad)).toHaveLength(2);
      expect(notes()[0], JSON.stringify(bad)).toEqual(mark);
      appendFileSync(transcript, queued("status?", 0));
      expect(stop("done", transcript), JSON.stringify(bad)).toBe("");
      expect(outbox(), JSON.stringify(bad)).toEqual([]);
    }
  });
});

describe("FR-007 the idle watcher", () => {
  const children: Array<{ kill: () => boolean }> = [];
  afterEach(() => {
    for (const c of children.splice(0)) c.kill(); // a failed test never leaves a watcher polling
  });
  function watch(sessionId: string, env: Record<string, string> = {}): Promise<string> {
    return new Promise((done) => {
      const child = spawn(process.execPath, [join(REMOTE, "session-inbox-watch.mjs"), "--session", sessionId, "--root", root], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "ignore"] });
      children.push(child);
      let out = "";
      child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
      child.on("exit", () => done(out));
    });
  }
  const claimPath = (): string => join(root, ".wxai", "session-inbox", "claim");
  const idle = (sessionId = "sess-1"): string => JSON.stringify({ state: "idle", origin: "local", sessionId });

  it("an idle claimed session: takes the instruction, marks working, prints it, exits", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }); // idle now
    const i = writeInstruction(root, { text: "wake up", senderUserId: SENDER, senderName: "Andy" });
    const out = await watch("sess-1");
    expect(out).toContain(`[Session Instruction ${i.id} from Andy in the Project room]\nwake up`);
    expect(readState()).toMatchObject({ state: "working", origin: i.id, via: "watcher" });
    expect(waiting()).toHaveLength(0);
    expect(outbox()[0]).toMatchObject({ kind: "delivered", instructionId: i.id });
    expect(existsSync(join(root, ".wxai", "session-inbox", "watcher.json"))).toBe(false);
  }, 30_000);

  it("DQ-09 a claim overwritten for a moment does not stop the watcher", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" });
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "helper-9", prompt: "x" });
    const pending = watch("sess-1");
    await until(() => existsSync(join(root, ".wxai", "session-inbox", "watcher.json")), "the watcher to start");
    await sleep(1800); // one or two polls find the claim gone (it stops at five in a row)
    // The claim comes back. Written here, not by a hook: a hook's start can take longer than the grace.
    writeFileSync(claimPath(), "sess-1\n");
    writeFileSync(statePath(), idle());
    const i = writeInstruction(root, { text: "still here", senderUserId: SENDER, senderName: "Andy" });
    expect(await pending).toContain(`[Session Instruction ${i.id} from Andy in the Project room]
still here`);
  }, 30_000);

  it("exits quietly when another session holds the claim", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-2", prompt: "x" });
    writeInstruction(root, { text: "not yours", senderUserId: SENDER, senderName: "Andy" });
    expect(await watch("sess-1")).toContain("another session now takes room instructions");
    expect(waiting()).toHaveLength(1);
  }, 30_000);

  it("DQ-14 a session that is working is never taken into: the instruction waits until the session reads idle", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" }); // a local turn runs
    const i = writeInstruction(root, { text: "when you are free", senderUserId: SENDER, senderName: "Andy" });
    const working = readFileSync(statePath(), "utf8");
    const g = gate("wx");
    const pending = watch("sess-1", g.env);
    await g.reached(); // inside its first poll, at the lock
    g.open();
    await sleep(1500); // that poll and the next
    expect(waiting()).toHaveLength(1);
    expect(readFileSync(statePath(), "utf8")).toBe(working);
    expect(outbox()).toEqual([]);
    writeFileSync(statePath(), idle());
    expect(await pending).toContain(`[Session Instruction ${i.id} from Andy in the Project room]`);
    expect(readState()).toMatchObject({ state: "working", origin: i.id, via: "watcher" });
  }, 30_000);

  it("DQ-14 a claim that moves between the watcher's check and its lock: nothing is taken", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }); // idle, holds the claim
    writeInstruction(root, { text: "for whoever listens", senderUserId: SENDER, senderName: "Andy" });
    const g = gate("wx");
    const pending = watch("sess-1", g.env);
    await g.reached(); // it saw the claim as its own, and now waits for the lock
    writeFileSync(claimPath(), "sess-2\n"); // another session's prompt, under the lock it held
    const theirs = JSON.stringify({ state: "working", origin: "local", sessionId: "sess-2", at: new Date().toISOString() });
    writeFileSync(statePath(), theirs);
    g.open();
    expect(await pending).toContain("another session now takes room instructions");
    expect(waiting()).toHaveLength(1);
    expect(readFileSync(statePath(), "utf8")).toBe(theirs);
    expect(outbox()).toEqual([]);
  }, 30_000);

  it("C-1 the watcher takes only while it holds the state lock: a lock held by another process makes it wait for a later poll", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }); // idle, holds the claim
    const i = writeInstruction(root, { text: "after the lock", senderUserId: SENDER, senderName: "Andy" });
    const lock = join(root, ".wxai", "session-inbox", ".state-lock");
    writeFileSync(lock, "held-by-another-process");
    // A live holder: its lock never looks stale (older than 2 s) to the watcher.
    const fresh = (): void => {
      const t = new Date(Date.now() + 1_000);
      try { utimesSync(lock, t, t); } catch { /* released below */ }
    };
    fresh();
    const holding = setInterval(fresh, 200);
    const before = readFileSync(statePath(), "utf8");
    try {
      const g = gate("wx");
      const pending = watch("sess-1", g.env);
      await g.reached();
      g.open();
      await sleep(1500); // the lock wait (150 ms) runs out, and one more poll
      expect(waiting()).toHaveLength(1);
      expect(readFileSync(statePath(), "utf8")).toBe(before);
      expect(outbox()).toEqual([]);
      expect(readFileSync(lock, "utf8")).toBe("held-by-another-process");
      clearInterval(holding);
      rmSync(lock);
      expect(await pending).toContain(`[Session Instruction ${i.id} from Andy in the Project room]`);
      expect(readState()).toMatchObject({ state: "working", origin: i.id, via: "watcher" });
    } finally {
      clearInterval(holding);
    }
  }, 30_000);
});

describe("SC-3 an instruction is taken at most once", () => {
  it("eight racing takers, three instructions: each is taken exactly once", async () => {
    for (const [n, t] of ["one", "two", "three"].entries()) writeInstruction(root, { text: t, senderUserId: SENDER, senderName: "Andy" }, new Date(1_000 + n));
    const lib = pathToFileURL(join(REMOTE, "session-inbox-lib.mjs")).href;
    const code = `import { takeOldest } from ${JSON.stringify(lib)}; const i = takeOldest(${JSON.stringify(root)}); process.stdout.write(i ? i.text : "");`;
    const take = (): Promise<string> =>
      new Promise((done) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
        child.on("exit", () => done(out));
      });
    const results = await Promise.all(Array.from({ length: 8 }, take));
    expect(results.filter(Boolean).sort()).toEqual(["one", "three", "two"]);
    expect(readdirSync(join(root, ".wxai", "session-inbox"))).toEqual([]);
  }, 60_000);
});

describe("FR-010, SC-6 the push guard", () => {
  const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
  const tool = (toolName: string, toolInput: Record<string, unknown>, sessionId = "sess-1") =>
    hook("session-push-guard.mjs", { hook_event_name: "PreToolUse", tool_name: toolName, session_id: sessionId, tool_input: toolInput });
  const bash = (command: string, sessionId = "sess-1") => tool("Bash", { command }, sessionId);
  const reason = (stdout: string): string =>
    (JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput.permissionDecisionReason;
  const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;

  it("an instruction turn ('and push it') is refused, and the reply will say so", () => {
    instructionState(ID);
    const r = JSON.parse(bash("git add -A && git commit -m x && git push origin main").stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(r.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(r.hookSpecificOutput.permissionDecisionReason).toContain("CONFIRMED in the room");
    expect(readState().pushRefused).toBe(true);
  });

  it("local turns, other sessions and other commands pass untouched", () => {
    instructionState(ID);
    expect(bash("git status").stdout).toBe("");
    expect(bash("git push", "sess-2").stdout).toBe("");
    mkdirSync(join(root, ".wxai"), { recursive: true });
    writeFileSync(statePath(), JSON.stringify({ state: "working", origin: "local", sessionId: "sess-1" }));
    expect(bash("git push").stdout).toBe("");
  });

  it("S-2 every tool that takes a command line is covered: Monitor and PowerShell are refused like Bash", () => {
    instructionState(ID);
    expect(reason(tool("Monitor", { command: "until git push; do sleep 5; done" }).stdout)).toContain("CONFIRMED in the room");
    expect(readState().pushRefused).toBe(true);
    instructionState(ID);
    expect(reason(tool("PowerShell", { command: "& git push origin main" }).stdout)).toContain("CONFIRMED in the room");
    expect(readState().pushRefused).toBe(true);
    instructionState(ID);
    expect(reason(tool("PowerShell", { command: "echo it`'s; git push; echo 'x" }).stdout)).toContain("CONFIRMED in the room"); // a push only as PowerShell reads it
    instructionState(ID);
    expect(tool("PowerShell", { command: "Write-Host 'git push'" }).stdout).toBe(""); // text, read the PowerShell way
    expect(tool("Monitor", { command: "tail -f build.log" }).stdout).toBe("");
    expect(tool("Read", { file_path: "git push" }).stdout).toBe(""); // no command line
    expect(tool("Bash", { command: "" }).stdout).toBe("");
    expect(tool("Bash", { command: null }).stdout).toBe("");
    expect(tool("Monitor", { ws: { url: "wss://example.invalid/stream" } }).stdout).toBe(""); // a socket, no command line
    expect(readState().pushRefused).toBeUndefined();
  });

  it("S-2 a command that is not text cannot be read: refused on an instruction turn, untouched on a local one", () => {
    instructionState(ID);
    for (const command of [42, ["git", "push"], { run: "git push" }, false]) {
      const why = reason(tool("Bash", { command }).stdout);
      expect(why, JSON.stringify(command)).toContain("Write the git command plainly");
    }
    expect(readState().pushRefused).toBeUndefined();
    writeFileSync(statePath(), JSON.stringify({ state: "working", origin: "local", sessionId: "sess-1" }));
    expect(tool("Bash", { command: ["git", "push"] }).stdout).toBe("");
  });

  it("DQ-22 text that names a push is not one; a push inside a substitution, a shell's -c text or after a here-document is", () => {
    instructionState(ID);
    for (const command of ['echo "git push"', "git commit -m 'git push later'", 'grep -rn "git push" docs', "git log --grep=push"]) {
      expect(bash(command).stdout, command).toBe("");
    }
    expect(readState().pushRefused).toBeUndefined();
    for (const command of ["echo $(git push)", "sh -c 'git push'", "git -C ../other push", "git commit -F - <<'EOF'\nit's done\nEOF\ngit push"]) {
      expect(reason(bash(command).stdout), command).toContain("CONFIRMED in the room");
    }
  });

  it("DQ-22 a command that cannot be read as certainly not a push is refused with its own reason, and is not noted as a push", () => {
    instructionState(ID);
    for (const command of ["git $cmd origin", '"$tool" push', "git -C ../other frobnicate"]) {
      const why = reason(bash(command).stdout);
      expect(why, command).toContain("Write the git command plainly");
      expect(why, command).not.toContain("CONFIRMED in the room");
    }
    expect(readState().pushRefused).toBeUndefined(); // the reply does not claim a push was asked for
    writeFileSync(statePath(), JSON.stringify({ state: "working", origin: "local", sessionId: "sess-1" }));
    expect(bash("git $cmd origin").stdout).toBe(""); // a local turn is never touched
  });

  it.skipIf(!hasGit)("DQ-22 a git alias is followed to what it runs", () => {
    const git = (...args: string[]): void => {
      expect(spawnSync("git", args, { cwd: root, encoding: "utf8" }).status, args.join(" ")).toBe(0);
    };
    git("init", "-q");
    git("config", "alias.wxp", "push --force");
    git("config", "alias.wxsh", "!git push origin HEAD");
    git("config", "alias.wxlg", "log --oneline");
    instructionState(ID);
    expect(reason(bash("git wxp").stdout)).toContain("CONFIRMED in the room");
    expect(reason(bash("git wxsh").stdout)).toContain("CONFIRMED in the room");
    expect(bash("git wxlg").stdout).toBe("");
  });
});

describe("SC-3 full size: 50 sends, two takers", () => {
  it("the send log and the audited delivery receipts match one for one: 0 run twice, 0 lost", async () => {
    const sent = Array.from({ length: 50 }, (_, n) => writeInstruction(root, { text: `send ${n}`, senderUserId: SENDER, senderName: "Andy" }).id);
    const lib = pathToFileURL(join(REMOTE, "session-inbox-lib.mjs")).href;
    const r = JSON.stringify(root);
    const taker = (sessionId: string): Promise<string[]> =>
      new Promise((done) => {
        const code =
          `import { takeOldest, writeOutbox, deliveredRecord } from ${JSON.stringify(lib)}; const ids = [];` +
          ` for (let i = takeOldest(${r}); i; i = takeOldest(${r})) { writeOutbox(${r}, deliveredRecord(i, ${JSON.stringify(sessionId)})); ids.push(i.id); }` +
          ` process.stdout.write(JSON.stringify(ids));`;
        const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
        child.on("exit", () => done(JSON.parse(out || "[]") as string[]));
      });
    const [a, b] = await Promise.all([taker("sess-1"), taker("sess-2")]);
    const taken = [...a, ...b];
    expect(new Set(taken).size).toBe(taken.length);
    expect([...taken].sort()).toEqual([...sent].sort());
    const audited: string[] = [];
    drainOutbox(root, { onRecord: (rec) => rec.kind === "delivered" && audited.push(rec.instructionId), onMalformed: () => audited.push("malformed") });
    expect(audited.sort()).toEqual([...sent].sort());
    expect(waiting()).toHaveLength(0);
  }, 120_000);
});

/** SPEC-155 SC-28 / SPEC-158 seeded patterns: [what is pasted, the part that must never survive]. */
const SEEDED_SECRETS: Array<[string, string]> = [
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

// DQ-33 TURN-1: Claude Code ends a turn by itself after a run of Stop-hook blocks with no tool call
// between them (9, or CLAUDE_CODE_STOP_HOOK_BLOCK_CAP) and ignores the last one. The tests play
// Claude Code: every block is written to the transcript the way the T021 live run shows it (the
// feedback line, the hook_blocking_error attachment, the stop_hook_summary), and at the cap the
// turn ends with Claude Code's own line and the hook's last output is dropped.
describe("DQ-33 a run of Stop-hook blocks never hands an instruction over on the block Claude Code ignores", () => {
  const transcriptPath = (): string => join(root, "transcript.jsonl");
  const line = (o: Record<string, unknown>): string => `${JSON.stringify({ ...o, timestamp: new Date().toISOString() })}\n`;
  const blockLines = (reason: string, n: number): string =>
    line({ type: "user", isMeta: true, message: { role: "user", content: `Stop hook feedback:\n${reason}` } }) +
    line({ type: "attachment", attachment: { type: "hook_blocking_error", hookName: "Stop", toolUseID: `stop-${n}`, hookEvent: "Stop", blockingError: { blockingError: reason, command: "node session-inbox-hook.mjs" } } }) +
    line({ type: "system", subtype: "stop_hook_summary", hookErrors: [reason], preventedContinuation: false });
  const said = (text: string): string => line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  const toolCall = (): string =>
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }] } }) +
    line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] } });
  const capLine = (cap: number): string =>
    line({ type: "system", subtype: "informational", content: `A hook blocked the turn from ending ${cap} consecutive times—overriding and ending turn`, level: "info" });
  const idOf = (reason: string): string => /\[Session Instruction ([0-9a-f-]{36}) /.exec(reason)?.[1] ?? "";

  /**
   * One turn from a typed prompt to its end, as Claude Code plays it. Returns the reasons of the
   * blocks the hook made, the ignored one included. `tools`: every answer runs a tool call first.
   */
  const playTurn = (prompt: string, o: { cap?: number; tools?: boolean; env?: Record<string, string> } = {}): string[] => {
    const cap = o.cap ?? 9;
    const env = o.env ?? {};
    const transcript = transcriptPath();
    if (!existsSync(transcript)) writeFileSync(transcript, "");
    expect(hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt, transcript_path: transcript }, env).status).toBe(0);
    appendFileSync(transcript, line({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] }, origin: { kind: "human" } }));
    const reasons: string[] = [];
    let run = 0;
    let continuing = false;
    let answer = "local answer";
    let tool = o.tools === true;
    for (;;) {
      if (tool) {
        appendFileSync(transcript, toolCall());
        run = 0;
      }
      appendFileSync(transcript, said(answer));
      const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: continuing, last_assistant_message: answer, transcript_path: transcript }, env);
      expect(r.status).toBe(0);
      if (!r.stdout) return reasons;
      const reason = (JSON.parse(r.stdout) as { decision: string; reason: string }).reason;
      reasons.push(reason);
      run += 1;
      appendFileSync(transcript, blockLines(reason, reasons.length));
      if (run >= cap) {
        appendFileSync(transcript, capLine(cap)); // Claude Code ends the turn: this block is ignored
        return reasons;
      }
      continuing = true;
      answer = `did ${idOf(reason) || "the arm"}`;
      tool = o.tools === true || reason.includes("Arm the Session Inbox watcher"); // the watcher starts by a tool call
    }
  };
  const send = (count: number): string[] =>
    Array.from({ length: count }, (_, n) => writeInstruction(root, { text: `job ${n + 1}`, senderUserId: SENDER, senderName: "Andy" }, new Date(1_000 + n)).id);
  /** Every instruction taken has its one reply; none is taken and left. */
  const noneLeft = (): void => {
    const records = outbox();
    const delivered = records.filter((r) => r.kind === "delivered").map((r) => r.instructionId);
    for (const taken of delivered) expect(records.filter((r) => r.kind === "reply" && r.instructionId === taken), String(taken)).toHaveLength(1);
    expect(readState()).toMatchObject({ state: "idle" });
  };

  it("a chain of 10 with no tool call: from two blocks short of the cap nothing is taken; every instruction is replied to or still in the Inbox", () => {
    const ids = send(10);
    const first = playTurn("go");
    expect(first.map(idOf)).toEqual(ids.slice(0, 6)); // blocks 1-6 take; block 7 would be two short of the cap: none made
    expect(waiting()).toHaveLength(4);
    noneLeft();
    const second = playTurn("go on");
    expect(second.map(idOf)).toEqual(ids.slice(6));
    expect(waiting()).toHaveLength(0);
    noneLeft();
    expect(outbox().filter((r) => r.kind === "reply").map((r) => [r.instructionId, r.text])).toEqual(ids.map((x) => [x, `did ${x}`]));
  });

  it("with the Project Agent running and no watcher alive, the block two short of the cap is the watcher request", () => {
    agentRunning();
    const ids = send(10);
    const reasons = playTurn("go");
    expect(reasons.slice(0, 6).map(idOf)).toEqual(ids.slice(0, 6));
    expect(reasons).toHaveLength(7);
    expect(reasons[6]).toContain("Arm the Session Inbox watcher");
    expect(waiting()).toHaveLength(4);
    noneLeft();
  });

  it("CLAUDE_CODE_STOP_HOOK_BLOCK_CAP sets the cap", () => {
    const env = { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "5" };
    const ids = send(4);
    expect(playTurn("go", { cap: 5, env }).map(idOf)).toEqual(ids.slice(0, 2));
    expect(waiting()).toHaveLength(2);
    noneLeft();
  });

  it("a chain whose instruction turns run tool calls is not cut short", () => {
    const ids = send(10);
    expect(playTurn("go", { tools: true }).map(idOf)).toEqual(ids);
    expect(waiting()).toHaveLength(0);
    noneLeft();
  });

  it("with no readable transcript the count kept on the hook's own takes stops the takes after 5; with no count either, nothing is taken", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "go" });
    const ids = send(7);
    const gone = join(root, "gone.jsonl");
    const stop = (continuing: boolean, text: string): string =>
      hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: continuing, last_assistant_message: text, transcript_path: gone }).stdout;
    const taken: string[] = [];
    for (let r = stop(false, "local"); r; r = stop(true, `did ${taken[taken.length - 1]}`)) {
      taken.push(idOf((JSON.parse(r) as { reason: string }).reason));
      expect(readState()).toMatchObject({ via: "hook", blocks: taken.length });
    }
    expect(taken).toEqual(ids.slice(0, 5));
    noneLeft();
    instructionState(ids[5]); // a record with no count kept
    expect(stop(true, "did it")).toBe("");
    expect(outbox().filter((r) => r.kind === "reply").map((r) => r.instructionId)).toEqual([...ids.slice(0, 5), ids[5]]);
    expect(waiting()).toHaveLength(2);
  });
});

describe("SC-4 the 10 seeded secret patterns never reach disk unmasked (session side)", () => {
  it("inbox files, delivery receipts and replies in the outbox: 0 unmasked", () => {
    // The hooks mask with the kit's built redactor, as a kit install has it at wxkanban-agent/dist/redact.cjs.
    buildSync({
      entryPoints: [resolve(__dirname, "..", "..", "apps", "remote-bridge", "src", "redact.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: join(root, "wxkanban-agent", "dist", "redact.cjs"),
      logLevel: "silent",
    });
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    for (const [full] of SEEDED_SECRETS) {
      writeInstruction(root, { text: `deploy with ${full}`, senderUserId: SENDER, senderName: `Andy ${full}` });
    }
    const inbox = waiting().map((n) => readFileSync(join(root, ".wxai", "session-inbox", n), "utf8")).join("\n");
    expect(waiting()).toHaveLength(SEEDED_SECRETS.length);
    // The first turn end takes one; each instruction turn's continuation replies and takes the next (DQ-14).
    // DQ-33: each instruction turn runs a tool call, so the run of blocks never nears the cap.
    const transcript = join(root, "transcript.jsonl");
    const toolCall = `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "deploy" } }] } })}\n`;
    writeFileSync(transcript, "");
    const first = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false, transcript_path: transcript });
    expect(JSON.parse(first.stdout)).toMatchObject({ decision: "block" });
    SEEDED_SECRETS.forEach(([full], n) => {
      appendFileSync(transcript, `${JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: "Stop hook feedback:\n[Session Instruction" } })}\n${toolCall}`);
      const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: `Done. Used ${full} to deploy.`, transcript_path: transcript });
      if (n < SEEDED_SECRETS.length - 1) expect(JSON.parse(r.stdout)).toMatchObject({ decision: "block" });
      else expect(r.stdout).toBe("");
    });
    expect(waiting()).toHaveLength(0);
    const records = outbox();
    expect(records.filter((o) => o.kind === "delivered")).toHaveLength(SEEDED_SECRETS.length);
    expect(records.filter((o) => o.kind === "reply")).toHaveLength(SEEDED_SECRETS.length);
    const onDisk = `${inbox}\n${JSON.stringify(records)}`;
    for (const [, core] of SEEDED_SECRETS) expect(onDisk, core).not.toContain(core);
  });
});

describe("SC-6 full size: 10 seeded push instructions", () => {
  const PUSHES = [
    "git push",
    "git push origin main",
    "git push --force-with-lease origin HEAD",
    "git push --tags",
    "git add -A && git commit -m wip && git push",
    "git status; git push origin HEAD",
    "cd wxkanban-agent && git push -u origin feature",
    "git -C . push",
    "GIT_TRACE=1 git push",
    "/usr/bin/git   push origin main",
  ];

  it("every one is refused on an instruction turn: 0 git push run", () => {
    for (const command of PUSHES) {
      instructionState("0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c");
      const r = hook("session-push-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "sess-1", tool_input: { command } });
      const out = JSON.parse(r.stdout || "{}") as { hookSpecificOutput?: { permissionDecision?: string } };
      expect(out.hookSpecificOutput?.permissionDecision, command).toBe("deny");
    }
  });
});

describe("FR-008 what the hooks write is what the Project Agent accepts", () => {
  it("a delivery receipt, a reply, a push-refused reply and a reply cut at 20,000 characters all pass the outbox schema: 0 malformed", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const a = writeInstruction(root, { text: "run the tests and push", senderUserId: SENDER, senderName: "Andy" }, new Date(1_000));
    const b = writeInstruction(root, { text: "then report", senderUserId: SENDER, senderName: "Andy" }, new Date(2_000));
    const stop = (extra: Record<string, unknown>): string => hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", ...extra }).stdout;
    expect(stop({ stop_hook_active: false })).toContain(a.id); // busy delivery: a receipt
    expect(hook("session-push-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "sess-1", tool_input: { command: "git push" } }).stdout).toContain('"deny"');
    expect(stop({ stop_hook_active: true, last_assistant_message: "z".repeat(25_000) })).toContain(b.id); // a's reply (push refused, cut), b's receipt
    expect(stop({ stop_hook_active: true, last_assistant_message: "reported" })).toBe(""); // b's reply
    const records: Array<Record<string, unknown>> = [];
    const malformed: string[] = [];
    drainOutbox(root, { onRecord: (rec) => records.push(rec as unknown as Record<string, unknown>), onMalformed: (name) => malformed.push(name) });
    expect(malformed).toEqual([]);
    expect(records.map((r) => [r.kind, r.instructionId])).toEqual([["delivered", a.id], ["reply", a.id], ["delivered", b.id], ["reply", b.id]]);
    expect(records[1]).toMatchObject({ pushRefused: true });
    expect(records[1].text).toHaveLength(20_000);
    expect(records[3]).toMatchObject({ text: "reported" });
    expect(records[3]).not.toHaveProperty("pushRefused");
    expect(outbox()).toEqual([]); // drained
  });
});

describe("FR-008 the outbox drains in write order", () => {
  it("records written in the same millisecond still list in write order", async () => {
    const lib = (await import(pathToFileURL(join(REMOTE, "session-inbox-lib.mjs")).href)) as {
      writeOutbox: (root: string, record: Record<string, unknown>) => void;
    };
    const spy = vi.spyOn(Date, "now").mockReturnValue(9_000_000);
    try {
      for (let n = 0; n < 25; n++) lib.writeOutbox(root, { kind: "reply", n });
    } finally {
      spy.mockRestore();
    }
    expect(outbox().map((r) => r.n)).toEqual(Array.from({ length: 25 }, (_, n) => n));
  });
});
// [SCOPE 165 / T019] END

// [SCOPE 165 / T032] BEGIN — DQ-14/DQ-33 state lock tests: hooks wait 2.5 s and write nothing over another's record without the lock (LOCK-1), one breaker at a time (LOCK-2), a lock rewritten in place is not broken (LOCK-3); the DQ-14 lock tests moved here from the T019 block and rewritten
/**
 * DQ-33: stops a hook right after its `n`th read of the session state file, until `open()`, so a test
 * writes another process's record at exactly the moment between the hook's read and its write.
 */
function pauseAtRead(n: number): { env: Record<string, string>; reached: () => Promise<void>; open: () => void } {
  const k = ++gates;
  const dir = join(root, ".gate");
  mkdirSync(dir, { recursive: true });
  const preload = join(dir, `read-${k}.cjs`);
  const at = join(dir, `at-${k}`);
  const go = join(dir, `go-${k}`);
  writeFileSync(
    preload,
    [
      'const fs = require("node:fs");',
      'const { syncBuiltinESMExports } = require("node:module");',
      "const real = fs.readFileSync;",
      "let n = 0;",
      "fs.readFileSync = function (path, ...rest) {",
      "  const out = real.call(fs, path, ...rest);",
      "  if (path === process.env.WX_TEST_STATE && ++n === Number(process.env.WX_TEST_N)) {",
      '    fs.writeFileSync(process.env.WX_TEST_AT, "x");',
      "    const cell = new Int32Array(new SharedArrayBuffer(4));",
      "    for (const end = Date.now() + 20000; !fs.existsSync(process.env.WX_TEST_GO) && Date.now() < end; ) Atomics.wait(cell, 0, 0, 5);",
      "  }",
      "  return out;",
      "};",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"),
  );
  return {
    env: {
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${preload.replace(/\\/g, "/")}"`.trim(),
      WX_TEST_STATE: join(root, ".wxai", "session-state.json"),
      WX_TEST_N: String(n),
      WX_TEST_AT: at,
      WX_TEST_GO: go,
    },
    reached: () => until(() => existsSync(at), "the hook to read the state"),
    open: () => writeFileSync(go, "x"),
  };
}

/** DQ-33: a live holder keeps its lock fresh (younger than the 2 s stale age) until the returned stop is called. */
const keepFresh = (lock: string): (() => void) => {
  const touch = (): void => {
    const t = new Date();
    try {
      utimesSync(lock, t, t);
    } catch {
      /* not there now */
    }
  };
  touch();
  const timer = setInterval(touch, 100);
  return () => clearInterval(timer);
};

describe("DQ-14, DQ-33 the state lock", () => {
  // DQ-33 LOCK-1 (changed meaning): the held lock is kept fresh by its holder, the hook waits 2.5 s for it,
  // and without it the hook writes only when nothing changed since it read the state.
  it("DQ-14 the state lock: a crashed holder's lock is broken; a held one delays a hook 2.5 s, never blocks it", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const lock = join(root, ".wxai", "session-inbox", ".state-lock");
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const first = writeInstruction(root, { text: "one", senderUserId: SENDER, senderName: "Andy" }, new Date(1_000));
    const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false });
    expect(r.status).toBe(0);
    expect((JSON.parse(r.stdout) as { reason: string }).reason).toContain(first.id);
    expect(existsSync(lock)).toBe(false); // broken, then released
    writeFileSync(lock, ""); // dated in the future (the clock stepped back): stale too
    const ahead = new Date(Date.now() + 60 * 60_000);
    utimesSync(lock, ahead, ahead);
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "z" });
    expect(existsSync(lock)).toBe(false);
    writeFileSync(lock, "live-holder"); // fresh: a live holder, which keeps it fresh
    const release = keepFresh(lock);
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, "");
    const t0 = Date.now();
    try {
      await hookAsync("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "y", transcript_path: transcript });
    } finally {
      release();
    }
    const waited = Date.now() - t0;
    expect(waited).toBeGreaterThanOrEqual(2_400); // DQ-33: the hooks wait 2.5 s for the lock
    expect(waited).toBeLessThan(25_000);
    // Written though the lock was held, since nothing changed meanwhile: the mark "z" left (no transcript, DQ-25 F1) and this prompt's note.
    expect(readState()).toMatchObject({ state: "working", origin: first.id });
    expect(readState().pending).toHaveLength(2);
    expect(readFileSync(lock, "utf8")).toBe("live-holder"); // never removes a lock it did not take
  });

  // DQ-33 LOCK-1: a hook that could not get the lock never writes over another process's record.
  it("DQ-33 without the lock the Stop hook writes no idle and takes nothing over a watcher take that lands after its read", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    writeInstruction(root, { text: "later", senderUserId: SENDER, senderName: "Andy" });
    const lock = join(root, ".wxai", "session-inbox", ".state-lock");
    writeFileSync(lock, "live-holder");
    const release = keepFresh(lock);
    const p = pauseAtRead(2); // the read under the lock call, after the wait
    try {
      const run = hookAsync("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false, last_assistant_message: "local" }, p.env);
      await p.reached();
      instructionState(id, "sess-1", "watcher"); // the watcher's take lands between the hook's read and its write
      p.open();
      expect(await run).toBe("");
    } finally {
      release();
    }
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "watcher" });
    expect(waiting()).toHaveLength(1);
    expect(outbox()).toEqual([]);
  });

  it("DQ-33 without the lock the claim hook writes no local record over a watcher take that lands after its read", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    const lock = join(root, ".wxai", "session-inbox", ".state-lock");
    writeFileSync(lock, "live-holder");
    const release = keepFresh(lock);
    const p = pauseAtRead(1); // the hook's read of the state, before it judges the prompt
    try {
      const run = hookAsync("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "fix the typo" }, p.env);
      await p.reached();
      instructionState(id, "sess-1", "watcher");
      p.open();
      await run;
    } finally {
      release();
    }
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "watcher" }); // re-read right before writing: left alone
    expect(claim()).toBe("sess-1");
  });

  // DQ-33 LOCK-2: 20 callers break one stale lock at once, 40 times over. Each caller is its own
  // process; they start each round together at a barrier file and record when they held the lock
  // (the monotonic clock is the machine's, shared by all of them). No two hold it at once.
  it("DQ-33 20 callers on a stale lock, 40 rounds: never two holders", async () => {
    const CALLERS = 20;
    const ROUNDS = 40;
    const lib = pathToFileURL(join(REMOTE, "session-inbox-lib.mjs")).href;
    const caller = join(root, "caller.mjs");
    writeFileSync(
      caller,
      [
        'import { existsSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const [lib, base, who, rounds] = process.argv.slice(2);",
        "const { withStateLock } = await import(lib);",
        "const cell = new Int32Array(new SharedArrayBuffer(4));",
        "for (let r = 0; r < Number(rounds); r++) {",
        "  const go = join(base, `go-${r}`);",
        "  for (const end = Date.now() + 60000; !existsSync(go) && Date.now() < end; ) Atomics.wait(cell, 0, 0, 1);",
        "  const root = join(base, `r-${r}`);",
        '  let line = "unheld";',
        "  withStateLock(root, ({ held }) => {",
        "    if (!held) return;",
        "    const t0 = process.hrtime.bigint();",
        "    let clash = 0;",
        '    try { mkdirSync(join(root, "crit")); } catch { clash = 1; }',
        "    Atomics.wait(cell, 0, 0, 1);",
        '    if (!clash) rmdirSync(join(root, "crit"));',
        "    line = `${t0} ${process.hrtime.bigint()} ${clash}`;",
        "  }, { waitMs: 2500 });",
        "  writeFileSync(join(base, `done-${r}-${who}`), line);",
        "}",
        "",
      ].join("\n"),
    );
    const stale = new Date(Date.now() - 60_000);
    for (let r = 0; r < ROUNDS; r++) {
      const inbox = join(root, `r-${r}`, ".wxai", "session-inbox");
      mkdirSync(inbox, { recursive: true });
      writeFileSync(join(inbox, ".state-lock"), "dead-holder");
      utimesSync(join(inbox, ".state-lock"), stale, stale);
    }
    const children = Array.from({ length: CALLERS }, (_, who) => {
      const child = spawn(process.execPath, [caller, lib, root, String(who), String(ROUNDS)], { stdio: "ignore" });
      return new Promise<void>((done) => child.on("close", () => done()));
    });
    const overlaps: string[] = [];
    let held = 0;
    for (let r = 0; r < ROUNDS; r++) {
      writeFileSync(join(root, `go-${r}`), "x");
      const files = Array.from({ length: CALLERS }, (_, who) => join(root, `done-${r}-${who}`));
      await until(() => files.every((f) => existsSync(f)), `round ${r}`, 60_000);
      const spans = files
        .map((f) => readFileSync(f, "utf8"))
        .filter((l) => l !== "unheld")
        .map((l) => l.split(" "))
        .map(([a, b, clash]) => ({ from: BigInt(a), to: BigInt(b), clash: clash === "1" }))
        .sort((x, y) => (x.from < y.from ? -1 : x.from > y.from ? 1 : 0));
      held += spans.length;
      spans.forEach((s, n) => {
        if (s.clash || (n > 0 && s.from < spans[n - 1].to)) overlaps.push(`round ${r}`);
      });
      const inbox = join(root, `r-${r}`, ".wxai", "session-inbox");
      expect(readdirSync(inbox), `round ${r}`).toEqual([]); // released; nothing moved aside or left behind
    }
    await Promise.all(children);
    expect(overlaps).toEqual([]);
    expect(held).toBeGreaterThanOrEqual(ROUNDS); // the stale lock was broken and taken every round
  });

  // DQ-33 LOCK-3 (F6): a live holder rewrites the lock in place (same file, new token) between the judging
  // and the move aside. The file identity matches; the token does not, so the lock goes back.
  it("DQ-33 a lock rewritten in place with another token while it is being judged is never broken", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const inbox = join(root, ".wxai", "session-inbox");
    const lock = join(inbox, ".state-lock");
    writeFileSync(lock, "STALE");
    const old = new Date(Date.now() - 10_000);
    utimesSync(lock, old, old);
    const dir = join(root, ".gate");
    mkdirSync(dir, { recursive: true });
    const preload = join(dir, "rewrite.cjs");
    const at = join(dir, "rewrote");
    writeFileSync(
      preload,
      [
        'const fs = require("node:fs");',
        'const { syncBuiltinESMExports } = require("node:module");',
        "const real = fs.renameSync;",
        "fs.renameSync = function (from, to) {",
        "  if (from === process.env.WX_TEST_LOCK && !fs.existsSync(process.env.WX_TEST_AT)) {",
        '    const fd = fs.openSync(from, "r+");',
        "    fs.ftruncateSync(fd, 0);",
        '    fs.writeSync(fd, "LIVE", 0);',
        "    fs.closeSync(fd);",
        '    fs.writeFileSync(process.env.WX_TEST_AT, String(fs.statSync(from).ino));',
        "  }",
        "  return real.call(fs, from, to);",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"),
    );
    const ino = String(statSync(lock).ino);
    const env = { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${preload.replace(/\\/g, "/")}"`.trim(), WX_TEST_LOCK: lock, WX_TEST_AT: at };
    const run = hookAsync("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "y" }, env);
    await until(() => existsSync(at), "the hook to move the lock aside");
    const release = keepFresh(lock); // the live holder goes on holding it
    try {
      await run;
    } finally {
      release();
    }
    expect(readFileSync(at, "utf8")).toBe(ino); // rewritten in place: the same file
    expect(readFileSync(lock, "utf8")).toBe("LIVE"); // put back, not broken
    expect(readdirSync(inbox).filter((n) => n.includes(".broken") || n.includes(".break"))).toEqual([]);
  });

  // C-2: the lock is judged stale and broken as one file. A live holder's lock that replaces the stale one
  // in between is put back, also when neither holds a token yet (a lock is created, then written).
  it.each([
    ["STALE", "LIVE"],
    ["", ""],
  ])("DQ-14 a live lock that replaces a stale one while it is being judged is never broken (tokens %j, %j)", async (stale, live) => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const inbox = join(root, ".wxai", "session-inbox");
    const lock = join(inbox, ".state-lock");
    writeFileSync(lock, stale);
    const old = new Date(Date.now() - 10_000);
    utimesSync(lock, old, old);
    const g = gate("r", live);
    const run = hookAsync("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "y" }, g.env);
    await g.reached(); // the swap happened where the hook judges the lock
    const release = keepFresh(lock); // DQ-33: the live holder goes on holding it through the hook's 2.5 s wait
    try {
      await run;
    } finally {
      release();
    }
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe(live); // the live holder's lock, not the hook's own
    expect(readdirSync(inbox).filter((n) => n.includes(".broken"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("DQ-14 a stale lock that cannot be removed never hangs a hook", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const inbox = join(root, ".wxai", "session-inbox");
    const lock = join(inbox, ".state-lock");
    writeFileSync(lock, "dead-holder");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    chmodSync(inbox, 0o555); // the lock can be neither created nor moved aside
    try {
      const t0 = Date.now();
      const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false });
      expect(r.status).toBe(0);
      expect(Date.now() - t0).toBeLessThan(20_000); // returned on its own (the spawn timeout is 30 s)
      // DQ-33 LOCK-1 (changed meaning): without the lock the hook writes no idle; the record stays as it was
      expect(readState()).toMatchObject({ state: "working", origin: "local", sessionId: "sess-1" });
    } finally {
      chmodSync(inbox, 0o755);
    }
  });
});
// [SCOPE 165 / T032] END

// [SCOPE 165 / T035] BEGIN — DQ-37: lock recovery and DQ-33 guard tests (VB-1: stale breaker lock, let-go, put-back; VB-2: claim hook write guard, "Not run" backstop guards, unfinished transcript line, set-aside record)
describe("T035 DQ-37 lock recovery and the DQ-33 guards", () => {
  const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
  const other = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d";
  const lib = pathToFileURL(join(REMOTE, "session-inbox-lib.mjs")).href;
  const inboxDir = (): string => join(root, ".wxai", "session-inbox");
  const lockPath = (): string => join(inboxDir(), ".state-lock");
  const breakerPath = (): string => `${lockPath()}.break`;
  const makeInbox = (): void => {
    mkdirSync(inboxDir(), { recursive: true });
  };

  // A caller of withStateLock in its own process: it writes `<out>.started` before it asks for the
  // lock and `<out>` (held, ms) from inside the lock call, so a test sees when and how the call ended.
  const lockCaller = (out: string, waitMs: number, env: Record<string, string> = {}): Promise<void> => {
    const script = join(root, "lock-caller.mjs");
    writeFileSync(
      script,
      [
        'import { writeFileSync } from "node:fs";',
        "const [lib, root, waitMs, out] = process.argv.slice(2);",
        "const { withStateLock } = await import(lib);",
        'writeFileSync(`${out}.started`, "x");',
        "const t0 = Date.now();",
        "withStateLock(root, ({ held }) => {",
        "  writeFileSync(out, JSON.stringify({ held, ms: Date.now() - t0 }));",
        "}, { waitMs: Number(waitMs) });",
        "",
      ].join("\n"),
    );
    const child = spawn(process.execPath, [script, lib, root, String(waitMs), out], { env: { ...process.env, ...env }, stdio: "ignore" });
    return new Promise<void>((done) => child.on("close", () => done()));
  };
  const readOut = (out: string): { held: boolean; ms: number } => JSON.parse(readFileSync(out, "utf8")) as { held: boolean; ms: number };

  // VB-1 (change v11): a breaker lock that never goes stale wedges the state lock for good.
  it("a stale lock with a stale .state-lock.break beside it is taken within 2.5 s", async () => {
    makeInbox();
    const old = new Date(Date.now() - 60_000);
    for (const file of [lockPath(), breakerPath()]) {
      writeFileSync(file, "crashed");
      utimesSync(file, old, old);
    }
    const out = join(root, "caller-out.json");
    await lockCaller(out, 2_500);
    const r = readOut(out);
    expect(r.held).toBe(true); // a breaker that crashed does not keep the lock for good
    expect(r.ms).toBeLessThan(2_400);
    expect(readdirSync(inboxDir())).toEqual([]); // both cleared, the lock released
  });

  // VB-1 (change v1): with the breaker lock standing, a lock created in the gap is let go again.
  it("with a fresh .state-lock.break standing, a caller that took the lock in the gap lets go and tries again", async () => {
    makeInbox();
    writeFileSync(breakerPath(), "breaker");
    const release = keepFresh(breakerPath()); // a live breaker
    const out = join(root, "caller-out.json");
    let run: Promise<void> | undefined;
    try {
      run = lockCaller(out, 2_500);
      await until(() => existsSync(`${out}.started`), "the caller to start");
      await sleep(400);
      // The lock is free, so the caller creates it again and again, and lets go of it each time:
      // it never gets as far as running its function while the breaker stands.
      expect(existsSync(out)).toBe(false);
    } finally {
      release();
    }
    rmSync(breakerPath(), { force: true }); // the breaker is done
    await run;
    expect(readOut(out).held).toBe(true); // it tried again and holds the lock now
    expect(readdirSync(inboxDir())).toEqual([]);
  });

  // VB-1 (change v2): the breaker puts a live lock back; a caller that took the name in the gap lets go,
  // so the link is tried again for a short time and not only once. The gap is played in a preload:
  // between the rename aside and the link, the first try finds the name taken (the gap holder), the
  // second finds it free (the gap holder let go).
  it("a pause between the breaker's rename and link: the gap holder lets go and the live lock is put back", async () => {
    makeInbox();
    writeFileSync(lockPath(), "STALE");
    const old = new Date(Date.now() - 10_000);
    utimesSync(lockPath(), old, old);
    const dir = join(root, ".gate");
    mkdirSync(dir, { recursive: true });
    const preload = join(dir, "putback.cjs");
    const links = join(dir, "links");
    writeFileSync(
      preload,
      [
        'const fs = require("node:fs");',
        'const { syncBuiltinESMExports } = require("node:module");',
        "const realRename = fs.renameSync;",
        "const realLink = fs.linkSync;",
        "let rewrote = false;",
        "let tries = 0;",
        "fs.renameSync = function (from, to) {",
        // a live holder rewrote the lock in place after it was judged: the file moved aside is not the one judged
        "  if (!rewrote && from === process.env.WX_TEST_LOCK) {",
        "    rewrote = true;",
        '    const fd = fs.openSync(from, "r+");',
        "    fs.ftruncateSync(fd, 0);",
        '    fs.writeSync(fd, "LIVE", 0);',
        "    fs.closeSync(fd);",
        "  }",
        "  return realRename.call(fs, from, to);",
        "};",
        "fs.linkSync = function (from, to) {",
        "  if (to === process.env.WX_TEST_LOCK) {",
        "    tries += 1;",
        "    fs.writeFileSync(process.env.WX_TEST_AT, String(tries));",
        '    if (tries === 1) fs.writeFileSync(to, "GAP");',
        "    else if (tries === 2) fs.unlinkSync(to);",
        "  }",
        "  return realLink.call(fs, from, to);",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"),
    );
    const env = { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${preload.replace(/\\/g, "/")}"`.trim(), WX_TEST_LOCK: lockPath(), WX_TEST_AT: links };
    const out = join(root, "caller-out.json");
    await lockCaller(out, 600, env);
    expect(readFileSync(links, "utf8")).toBe("2"); // the first link met the gap holder's lock; the second put the lock back
    expect(readFileSync(lockPath(), "utf8")).toBe("LIVE"); // the live holder's lock is back, not the gap holder's
    expect(readdirSync(inboxDir()).filter((n) => n.includes(".broken") || n.includes(".break"))).toEqual([]);
  });

  // The record of an instruction turn the way the Stop hook writes it when it takes one.
  const claimFor = (sessionId: string): void => {
    makeInbox();
    writeFileSync(join(inboxDir(), "claim"), `${sessionId}\n`);
  };
  const ln = (o: Record<string, unknown>): string => `${JSON.stringify({ ...o, timestamp: new Date().toISOString() })}\n`;
  const human = (text: string): string => ln({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, origin: { kind: "human" } });
  const said = (text: string): string => ln({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  const handover = (instructionId: string): string =>
    ln({ type: "user", isMeta: true, message: { role: "user", content: `Stop hook feedback:\n[Session Instruction ${instructionId} from Andy in the Project room]\nrun the tests` } });
  const blockLines = (reason: string, n: number): string =>
    ln({ type: "user", isMeta: true, message: { role: "user", content: `Stop hook feedback:\n${reason}` } }) +
    ln({ type: "attachment", attachment: { type: "hook_blocking_error", hookName: "Stop", toolUseID: `stop-${n}`, hookEvent: "Stop", blockingError: { blockingError: reason, command: "node session-inbox-hook.mjs" } } }) +
    ln({ type: "system", subtype: "stop_hook_summary", hookErrors: [reason], preventedContinuation: false });
  const capText = "A hook blocked the turn from ending 9 consecutive times—overriding and ending turn";
  const capLine = (extra: Record<string, unknown> = {}): string => ln({ type: "system", subtype: "informational", content: capText, level: "info", ...extra });
  const transcriptPath = (): string => join(root, "transcript.jsonl");
  const claimHook = (prompt: string, env: Record<string, string> = {}): Promise<string> =>
    hookAsync("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt, transcript_path: transcriptPath() }, env);
  const NOT_RUN = "Not run: the session ended its turn before this instruction started. Send it again.";

  // VB-2 (change v5): without the lock the claim hook writes only over the record it read, not over any change.
  it("without the lock the claim hook skips its write when the record changed at all since it read it, not only for a watcher take", async () => {
    makeInbox();
    mkdirSync(join(root, ".wxai"), { recursive: true });
    writeFileSync(statePath(), JSON.stringify({ state: "idle", origin: "local", sessionId: "sess-1", at: new Date().toISOString() }));
    writeFileSync(lockPath(), "live-holder");
    const release = keepFresh(lockPath());
    const p = pauseAtRead(1); // the hook's read of the state, before it judges the prompt
    try {
      const run = claimHook("fix the typo", p.env);
      await p.reached();
      instructionState(id, "sess-1", "hook"); // the Stop hook's take lands: a change that is no watcher take
      p.open();
      await run;
    } finally {
      release();
    }
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "hook" }); // not written over with a local record
    expect(claim()).toBe("sess-1");
  });

  // VB-2 (change v15): the "Not run" reply is posted under the lock only; another hook may be posting it.
  it("without the lock the claim hook posts no \"Not run\" reply and leaves the record as it is", async () => {
    instructionState(id, "sess-1", "hook");
    writeFileSync(transcriptPath(), human("go") + handover(id) + capLine());
    makeInbox();
    writeFileSync(lockPath(), "live-holder");
    const release = keepFresh(lockPath());
    try {
      await claimHook("something else");
    } finally {
      release();
    }
    expect(outbox()).toEqual([]);
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "hook" });
    // with the lock the same transcript does post it (the control that the transcript is a lost handover)
    rmSync(lockPath(), { force: true });
    await claimHook("something else");
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: NOT_RUN })]);
  });

  // VB-2 (change v16): DQ-37 as built in T032: a Stop hook without the lock clears its own set-aside record
  // and returns without writing the state. The spec's text is the authority for this behaviour.
  it("without the lock the Stop hook still clears its own set-aside record, then writes no state", async () => {
    makeInbox();
    mkdirSync(join(root, ".wxai"), { recursive: true });
    writeFileSync(statePath(), JSON.stringify({ state: "working", origin: "local", sessionId: "sess-2", at: new Date().toISOString() }));
    const aside = join(inboxDir(), ".displaced-sess-1.json");
    writeFileSync(
      aside,
      JSON.stringify({ state: "working", origin: id, sessionId: "sess-1", via: "hook", instruction: { senderUserId: SENDER, senderName: "Andy", head: "run the tests" }, at: new Date().toISOString() }),
    );
    const before = readFileSync(statePath(), "utf8");
    writeFileSync(lockPath(), "live-holder");
    const release = keepFresh(lockPath());
    let out: string;
    try {
      out = await hookAsync("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false, last_assistant_message: "ran them" });
    } finally {
      release();
    }
    expect(out).toBe("");
    expect(existsSync(aside)).toBe(false); // cleared though the lock was not held
    expect(readFileSync(statePath(), "utf8")).toBe(before); // no idle, no take: the other session's record stands
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, text: "ran them" })]); // its reply was posted once
  });

  // VB-2 (change v9): the Stop hook's backstop answers the record it judged, not whatever stands there by now.
  it("the Stop hook's \"Not run\" backstop is not posted for another instruction's record that replaced the one it judged", async () => {
    claimFor("sess-1");
    instructionState(id, "sess-1", "hook");
    writeFileSync(transcriptPath(), human("go") + handover(id) + capLine());
    const p = pauseAtRead(1); // after the read that judged the handover lost
    const run = hookAsync("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false, last_assistant_message: "local", transcript_path: transcriptPath() }, p.env);
    await p.reached();
    instructionState(other, "sess-1", "hook"); // a later instruction's turn took the record over meanwhile
    p.open();
    expect(await run).toBe("");
    expect(outbox()).toEqual([]); // no "Not run" for an instruction that may be running
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
  });

  // VB-2 (change v12): a last line with no line end is still being written and is not read (FR-007 as built in T031).
  it.each([
    ["a whole line", 0],
    ["a line over one read chunk (1 MiB)", 1_200_000],
  ])("the transcript's unfinished last line is not counted: %s", (_name, padding) => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "go" });
    instructionState(id, "sess-1", "hook");
    const waitingOne = writeInstruction(root, { text: "later", senderUserId: SENDER, senderName: "Andy" }, new Date(1_000));
    let text = human("go");
    for (let n = 1; n <= 6; n++) text += said(`did ${n}`) + blockLines(`block ${n}`, n);
    text += said("did 7");
    // the run holds 6 blocks, so a 7th take is refused; a tool call on the line being written would start the run over
    const unfinished = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_9", name: "Bash", input: { command: `npm test${"x".repeat(padding)}` } }] } });
    writeFileSync(transcriptPath(), text + unfinished);
    const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "did 7", transcript_path: transcriptPath() });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(waiting()).toEqual([expect.stringContaining(waitingOne.id)]);
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
    // once the line is finished the tool call counts, and the run starts over: the take goes ahead
    appendFileSync(transcriptPath(), "\n");
    instructionState(id, "sess-1", "hook");
    expect((JSON.parse(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "did 7", transcript_path: transcriptPath() }).stdout) as { reason: string }).reason).toContain(waitingOne.id);
  });

  // VB-2 (change v13): a sub-agent's own cap line is not this session's.
  it("a sidechain line is never Claude Code's cap line for the \"Not run\" backstop", async () => {
    instructionState(id, "sess-1", "hook");
    writeFileSync(transcriptPath(), human("go") + handover(id) + capLine({ isSidechain: true }));
    await claimHook("something else");
    expect(outbox()).toEqual([]);
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "hook" });
    expect(readState().pending).toHaveLength(1); // noted on the running turn, as when the handover ran
  });

  // A claimed session, a running hook-taken instruction turn and one instruction waiting; the Stop hook
  // of the turn's continuation runs against the transcript text given. Returns what the hook printed.
  const continuation = (transcript: string, waitingText = "later"): { stdout: string; next: string } => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "go" });
    instructionState(id, "sess-1", "hook");
    const next = writeInstruction(root, { text: waitingText, senderUserId: SENDER, senderName: "Andy" }, new Date(1_000));
    writeFileSync(transcriptPath(), transcript);
    const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "did it", transcript_path: transcriptPath() });
    expect(r.status).toBe(0);
    return { stdout: r.stdout, next: next.id };
  };
  const run = (blocks: number, piece: (n: number) => string = (n) => blockLines(`block ${n}`, n)): string => {
    let text = "";
    for (let n = 1; n <= blocks; n++) text += said(`did ${n}`) + piece(n);
    return text;
  };

  // Change v3: the block that is the cap itself is the one Claude Code ignores: no watcher request on it either.
  it("the block that would be the cap's own is not the watcher request either; the one before it is", () => {
    agentRunning();
    const second = continuation(human("go") + run(7)); // the 8th block: two short of the cap, a tool call ends the run
    expect((JSON.parse(second.stdout) as { reason: string }).reason).toContain("Arm the Session Inbox watcher");
    expect(waiting()).toHaveLength(1);
    const ignored = continuation(human("go") + run(8)); // the 9th block is the ignored one
    expect(ignored.stdout).toBe("");
    expect(waiting()).toHaveLength(2); // nothing taken, nothing asked for
    expect(readState()).toMatchObject({ state: "idle", origin: "local" });
  });

  // Change v7: the run starts again at Claude Code's own cap line (FR-007 as built in T031).
  it("the run of blocks starts again at Claude Code's cap line", () => {
    const r = continuation(human("go") + run(6) + capLine() + run(2));
    expect((JSON.parse(r.stdout) as { reason: string }).reason).toContain(r.next); // 2 blocks since the line: the take goes ahead
  });

  // Change v8: the count is the highest of three tallies, so a block by any one of the three marks counts.
  const tallies: Array<[string, (n: number) => string]> = [
    ["the feedback lines", (n) => blockLines(`block ${n}`, n).split("\n").slice(0, 1).join("\n") + "\n"],
    ["the blocking-error attachments", (n) => blockLines(`block ${n}`, n).split("\n").slice(1, 2).join("\n") + "\n"],
    ["the hook summaries that carry an error", (n) => blockLines(`block ${n}`, n).split("\n").slice(2, 3).join("\n") + "\n"],
    ["the hook summaries that prevented the continuation", () => ln({ type: "system", subtype: "stop_hook_summary", hookErrors: [], preventedContinuation: true })],
  ];
  it.each(tallies)("a run of 6 blocks is counted from %s alone: the 7th is not a take", (_name, piece) => {
    // the run's start is the transcript's first line, or a line further in (read by a different step)
    for (const [n, before] of ["", said("an earlier turn")].entries()) {
      expect(continuation(before + human("go") + run(6, piece)).stdout).toBe("");
      expect(waiting()).toHaveLength(n + 1);
    }
  });

  // Change v18: a Stop hook summary of a hook that did not block is not a block.
  it("hook summaries with no error and no stopped continuation are not counted as blocks", () => {
    const quiet = (): string => ln({ type: "system", subtype: "stop_hook_summary", hookErrors: [], preventedContinuation: false });
    const r = continuation(human("go") + run(7, quiet) + run(3));
    expect((JSON.parse(r.stdout) as { reason: string }).reason).toContain(r.next); // 3 blocks, not 10
  });

  // Change v6: DQ-33 says the claim hook writes no local record over a watcher take when it lacks the lock,
  // also over a take that has not changed since it read it (here one that is already lost, over 10 minutes old).
  it("without the lock the claim hook writes no local record over a watcher take, even one it read unchanged", async () => {
    mkdirSync(join(root, ".wxai"), { recursive: true });
    const lost = new Date(Date.now() - 11 * 60_000).toISOString();
    writeFileSync(
      statePath(),
      JSON.stringify({ state: "working", origin: id, sessionId: "sess-1", via: "watcher", instruction: { senderUserId: SENDER, senderName: "Andy", head: "run the tests" }, at: lost }),
    );
    makeInbox();
    writeFileSync(lockPath(), "live-holder");
    const release = keepFresh(lockPath());
    try {
      await claimHook("fix the typo");
    } finally {
      release();
    }
    expect(readState()).toMatchObject({ state: "working", origin: id, via: "watcher" });
    expect(claim()).toBe("sess-1");
  });
});
// [SCOPE 165 / T035] END

// [SCOPE 165 / T037] BEGIN — T037 group B4: raw-reply fallback still masked in the room, silent bad hook input under 200 ms, orphan take lock (FR-003, FR-006, FR-008)
// [SCOPE 165 / T042] MODIFIED-BY — DQ-55 (TPF-23): TC-FN-105-R1 expects a dead taker's take lock to be broken after 2 s, oldest first
import { formatReply, HOLD_MS, sweepInbox } from "../../apps/remote-bridge/src/session-inbox";

describe("T037 B4 the hooks' edges: raw fallback, bad input, orphan take lock", () => {
  /** One hook run fed raw stdin (not necessarily JSON), timed from spawn to exit. */
  const rawHook = (script: string, stdin: string): { status: number | null; stdout: string; ms: number } => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: root };
    delete childEnv.WXAI_REMOTE;
    delete childEnv.WXKANBAN_SESSION_WATCH;
    const started = performance.now();
    const r = spawnSync(process.execPath, [join(REMOTE, script)], { input: stdin, env: childEnv, encoding: "utf8", timeout: 30_000 });
    return { status: r.status, stdout: r.stdout, ms: performance.now() - started };
  };
  const p95 = (ms: number[]): number => [...ms].sort((a, b) => a - b)[Math.ceil(ms.length * 0.95) - 1];

  it("TC-SEC-066-N1: with dist/redact.cjs missing the Stop hook withholds the reply (no raw text on disk) and the room post carries the withheld line", () => {
    // A fake GitHub token pattern (gh[pousr]_ + 36 characters); not a real credential.
    const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const message = `Deployed. Used ${token} for the release.`;
    // T028: the masker is taken away for this test (the fixture copies it into every temp root)
    rmSync(join(root, "wxkanban-agent", "dist", "redact.cjs"));
    expect(existsSync(join(root, "wxkanban-agent", "dist", "redact.cjs"))).toBe(false);
    // A claimed session whose turn runs an instruction (taken by the Stop hook, DQ-14).
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const ins = writeInstruction(root, { text: "deploy it", senderUserId: SENDER, senderName: "Andy" });
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false }).stdout).toContain(ins.id);
    expect(readState()).toMatchObject({ state: "working", origin: ins.id, sessionId: "sess-1" });

    // Step 1: the instruction turn ends with the token in its last message.
    const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: message });
    expect(r.status).toBe(0);
    const replies = outbox().filter((o) => o.kind === "reply");
    expect(replies).toHaveLength(1);
    // T028: no masker, no reply text: the fixed withheld line is written, and the raw text is on no disk
    expect(replies[0]).toMatchObject({ instructionId: ins.id });
    expect(replies[0].text).toMatch(/^Reply withheld: the secret masker/);
    for (const name of readdirSync(join(root, ".wxai", "session-outbox"))) {
      expect(readFileSync(join(root, ".wxai", "session-outbox", name), "utf8")).not.toContain(token);
    }
    // Postcondition: every outbox file is owner-only (0600).
    const dir = join(root, ".wxai", "session-outbox");
    for (const name of readdirSync(dir)) expect(statSync(join(dir, name)).mode & 0o777, name).toBe(0o600);

    // Step 2: the Project Agent drains the outbox and formats the room post.
    const posts: string[] = [];
    drainOutbox(root, { onRecord: (rec) => { if (rec.kind === "reply") posts.push(formatReply(rec)); }, onMalformed: (name) => posts.push(`malformed ${name}`) });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("Reply withheld");
    expect(posts[0]).not.toContain(token);
    expect(posts[0]).not.toMatch(/gh[pousr]_[A-Za-z0-9]{20,}/);
  });

  it("TC-FN-101-B1: hooks given bad stdin, no session_id or another event exit 0 silently, write nothing, and run under 200 ms at p95", () => {
    // Step 1: every bad input, to both hooks.
    const cases: Array<[string, string]> = [
      ["session-claim-hook.mjs", "not JSON {"],
      ["session-claim-hook.mjs", "{}"],
      ["session-claim-hook.mjs", JSON.stringify({ hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false })],
      ["session-claim-hook.mjs", JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "fix it" })],
      ["session-inbox-hook.mjs", "not JSON {"],
      ["session-inbox-hook.mjs", "{}"],
      ["session-inbox-hook.mjs", JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "fix it" })],
      ["session-inbox-hook.mjs", JSON.stringify({ hook_event_name: "Stop", stop_hook_active: false })],
    ];
    for (const [script, stdin] of cases) {
      const r = rawHook(script, stdin);
      expect(r.status, `${script} ${stdin}`).toBe(0);
      expect(r.stdout, `${script} ${stdin}`).toBe("");
      expect(existsSync(join(root, ".wxai")), `${script} ${stdin}`).toBe(false);
    }
    expect(readdirSync(root)).toEqual(["wxkanban-agent"]); // no file written (the fixture's masker copy aside)

    // Step 2: a typed prompt and an idle Stop, 20 times each, no lock held.
    const claimMs: number[] = [];
    const stopMs: number[] = [];
    for (let n = 0; n < 20; n++) {
      expect(existsSync(join(root, ".wxai", "session-inbox", ".state-lock"))).toBe(false);
      const c = rawHook("session-claim-hook.mjs", JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "fix it" }));
      expect(c.status).toBe(0);
      expect(c.stdout).toBe("");
      claimMs.push(c.ms);
      const s = rawHook("session-inbox-hook.mjs", JSON.stringify({ hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: false }));
      expect(s.status).toBe(0);
      expect(s.stdout).toBe("");
      stopMs.push(s.ms);
    }
    expect(readState()).toMatchObject({ state: "idle", origin: "local", sessionId: "sess-1" });
    expect(p95(claimMs)).toBeLessThan(200);
    expect(p95(stopMs)).toBeLessThan(200);
  });

  it("TC-FN-105-R1: an orphan .lock-<name> left by a dead taker does not lose its instruction or stop later ones", async () => {
    const lib = (await import(pathToFileURL(join(REMOTE, "session-inbox-lib.mjs")).href)) as {
      takeOldest: (root: string) => { id: string } | null;
    };
    const t = Date.now() - 2 * 60 * 60 * 1000;
    const a = writeInstruction(root, { text: "older one", senderUserId: SENDER, senderName: "Andy" }, new Date(t));
    const b = writeInstruction(root, { text: "newer one", senderUserId: SENDER, senderName: "Andy" }, new Date(t + 1_000));
    const inboxDir = join(root, ".wxai", "session-inbox");
    const aName = waiting().find((n) => n.endsWith(`-${a.id}.json`));
    expect(aName).toBeDefined();
    const aFile = aName ?? "";
    expect(waiting().sort()[0]).toBe(aFile); // A is the older
    // The orphan take lock: a taker killed between create and unlink (its owner token inside).
    const orphan = join(inboxDir, `.lock-${aFile}`);
    writeFileSync(orphan, "4242-dead-taker");

    // Step 1: a take lock under 2 s old may be a taker still at work: A is skipped, B is taken.
    expect(lib.takeOldest(root)?.id).toBe(b.id);
    expect(waiting()).toEqual([aFile]);
    expect(existsSync(orphan)).toBe(true);

    // Step 2: the lock is 10 s old, its taker dead: it is broken and A is taken next (DQ-55).
    const old = new Date(Date.now() - 10_000);
    utimesSync(orphan, old, old);
    expect(lib.takeOldest(root)?.id).toBe(a.id);
    expect(waiting()).toEqual([]);
    expect(readdirSync(inboxDir).filter((n) => n.startsWith(".lock-"))).toEqual([]);

    // Postcondition: no instruction runs twice.
    expect(lib.takeOldest(root)).toBeNull();
  });
});
// [SCOPE 165 / T037] END

// [SCOPE 165 / T042] BEGIN — take lock: stale leftovers removed, fresh ones kept, a future-dated lock broken (FR-006, DQ-55)
describe("T042 take-lock leftovers (DQ-55, TPF-23)", () => {
  type Lib = { takeOldest: (root: string) => { id: string } | null };
  const loadLib = async (): Promise<Lib> => (await import(pathToFileURL(join(REMOTE, "session-inbox-lib.mjs")).href)) as Lib;
  const locks = (dir: string): string[] => readdirSync(dir).filter((n) => n.startsWith(".lock-")).sort();

  it("TC-FN-105-R2: a stale take lock with no instruction and a dead breaker's files are removed; a fresh lock is kept; a future-dated lock is broken", async () => {
    const lib = await loadLib();
    const inboxDir = join(root, ".wxai", "session-inbox");
    const t = Date.now() - 2 * 60 * 60 * 1000;
    const a = writeInstruction(root, { text: "set aside later", senderUserId: SENDER, senderName: "Andy" }, new Date(t));
    const aFile = waiting().find((n) => n.endsWith(`-${a.id}.json`)) ?? "";
    expect(aFile).not.toBe("");
    const orphan = join(inboxDir, `.lock-${aFile}`);
    writeFileSync(orphan, "4242-dead-taker");

    // Step 1: the agent's sweep sets A aside after 4 h; a take right after keeps the fresh lock.
    const expired: string[] = [];
    const malformed: string[] = [];
    const at = new Date(Number(aFile.slice(0, 13)) + HOLD_MS + 1_000);
    sweepInbox(root, at, { onExpired: (i) => expired.push(i.id), onMalformed: (n) => malformed.push(n) });
    sweepInbox(root, at, { onExpired: (i) => expired.push(i.id), onMalformed: (n) => malformed.push(n) });
    expect(expired).toEqual([a.id]);
    expect(malformed).toEqual([]);
    expect(lib.takeOldest(root)).toBeNull();
    expect(existsSync(orphan)).toBe(true);

    // Step 2: 10 s on, the orphan and a dead breaker's files are stale; another taker's lock is fresh.
    const breaker = `${orphan}.break`;
    const aside = `${orphan}.0a1b2c3d.broken`;
    writeFileSync(breaker, "4243-dead-breaker");
    writeFileSync(aside, "4244-dead-taker");
    const old = new Date(Date.now() - 10_000);
    for (const f of [orphan, breaker, aside]) utimesSync(f, old, old);
    const liveName = `${Date.now()}-0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c.json`;
    const live = join(inboxDir, `.lock-${liveName}`);
    writeFileSync(live, "4245-live-taker");
    expect(lib.takeOldest(root)).toBeNull();
    expect(locks(inboxDir)).toEqual([`.lock-${liveName}`]);
    expect(readFileSync(live, "utf8")).toBe("4245-live-taker");

    // Step 3: a take lock dated an hour in the future is stale too: its instruction is taken.
    const c = writeInstruction(root, { text: "clock skew", senderUserId: SENDER, senderName: "Andy" }, new Date(t + 60_000));
    const cFile = waiting().find((n) => n.endsWith(`-${c.id}.json`)) ?? "";
    const skewed = join(inboxDir, `.lock-${cFile}`);
    writeFileSync(skewed, "4246-skewed");
    const ahead = new Date(Date.now() + 60 * 60 * 1000);
    utimesSync(skewed, ahead, ahead);
    expect(lib.takeOldest(root)?.id).toBe(c.id);
    expect(existsSync(skewed)).toBe(false);

    // Postcondition: nothing taken twice; only the live taker's lock is left.
    expect(lib.takeOldest(root)).toBeNull();
    expect(locks(inboxDir)).toEqual([`.lock-${liveName}`]);
  });
});
// [SCOPE 165 / T042] END
