/**
 * SPEC-165 (SCOPE-165) T019 — the Room Session Line, Developer Session side: the claim hook, the
 * Session Inbox Stop hook, the idle watcher and the push guard in `_wxAI/remote/`. Each runs as a
 * real `node` process against a temp project root (CLAUDE_PROJECT_DIR), the way Claude Code runs
 * it. No network, no database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { pathToFileURL } from "url";
import { writeInstruction } from "../../apps/remote-bridge/src/session-inbox";

// [SCOPE 165 / T019] BEGIN — Room Session Line hook tests (FR-003, FR-005 – FR-008, FR-010, SC-3, SC-6)
const REMOTE = resolve(__dirname, "..", "..", "..", "_wxAI", "remote");
const SENDER = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

// Each hook is a real node start: 1-3 s apiece on a machine with antivirus scanning, more under a full-suite run.
vi.setConfig({ testTimeout: 120_000 });

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spec165-hooks-"));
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
const instructionState = (id: string, sessionId = "sess-1"): void => {
  mkdirSync(join(root, ".wxai"), { recursive: true });
  writeFileSync(
    statePath(),
    JSON.stringify({ state: "working", origin: id, sessionId, instruction: { senderUserId: SENDER, senderName: "Andy", head: "run the tests" } }),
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

  it("the prompt that carries the running instruction keeps its origin", () => {
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    instructionState(id);
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: `[Session Instruction ${id} from Andy in the Project room]\nrun` });
    expect(readState()).toMatchObject({ state: "working", origin: id });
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
    expect(readState()).toMatchObject({ state: "working", origin: first.id, sessionId: "sess-1" });
    expect(outbox()).toEqual([expect.objectContaining({ kind: "delivered", instructionId: first.id, senderUserId: SENDER })]);
    expect(waiting()).toHaveLength(1);
  });

  it("a hook continuation (stop_hook_active) takes nothing more; its reply goes to the outbox", () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    instructionState(id);
    writeInstruction(root, { text: "later", senderUserId: SENDER, senderName: "Andy" });
    const r = hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true, last_assistant_message: "All 12 tests pass." });
    expect(r.stdout).toBe("");
    expect(waiting()).toHaveLength(1);
    expect(outbox()).toEqual([expect.objectContaining({ kind: "reply", instructionId: id, head: "run the tests", text: "All 12 tests pass." })]);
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
    expect(armed.reason).toContain("--session sess-1");
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1", stop_hook_active: true }).stdout).toBe("");
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }, { WXKANBAN_SESSION_WATCH: "0" }).stdout).toBe("");
    writeFileSync(join(root, ".wxai", "session-inbox", "watcher.json"), JSON.stringify({ pid: process.pid, sessionId: "sess-1" }));
    expect(hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }).stdout).toBe("");
  });
});

describe("FR-007 the idle watcher", () => {
  function watch(sessionId: string): Promise<string> {
    return new Promise((done) => {
      const child = spawn(process.execPath, [join(REMOTE, "session-inbox-watch.mjs"), "--session", sessionId, "--root", root], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
      child.on("exit", () => done(out));
    });
  }

  it("an idle claimed session: takes the instruction, marks working, prints it, exits", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" }); // idle now
    const i = writeInstruction(root, { text: "wake up", senderUserId: SENDER, senderName: "Andy" });
    const out = await watch("sess-1");
    expect(out).toContain(`[Session Instruction ${i.id} from Andy in the Project room]\nwake up`);
    expect(readState()).toMatchObject({ state: "working", origin: i.id });
    expect(waiting()).toHaveLength(0);
    expect(outbox()[0]).toMatchObject({ kind: "delivered", instructionId: i.id });
    expect(existsSync(join(root, ".wxai", "session-inbox", "watcher.json"))).toBe(false);
  }, 30_000);

  it("DQ-09 a claim overwritten for a moment does not stop the watcher", async () => {
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" });
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "helper-9", prompt: "x" });
    const pending = watch("sess-1");
    await new Promise((r) => setTimeout(r, 1800));
    hook("session-claim-hook.mjs", { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt: "x" });
    hook("session-inbox-hook.mjs", { hook_event_name: "Stop", session_id: "sess-1" });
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
  const bash = (command: string, sessionId = "sess-1") =>
    hook("session-push-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: sessionId, tool_input: { command } });

  it("an instruction turn ('and push it') is refused, and the reply will say so", () => {
    instructionState("0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c");
    const r = JSON.parse(bash("git add -A && git commit -m x && git push origin main").stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(r.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(r.hookSpecificOutput.permissionDecisionReason).toContain("CONFIRMED in the room");
    expect(readState().pushRefused).toBe(true);
  });

  it("local turns, other sessions and other commands pass untouched", () => {
    instructionState("0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c");
    expect(bash("git status").stdout).toBe("");
    expect(bash("git push", "sess-2").stdout).toBe("");
    mkdirSync(join(root, ".wxai"), { recursive: true });
    writeFileSync(statePath(), JSON.stringify({ state: "working", origin: "local", sessionId: "sess-1" }));
    expect(bash("git push").stdout).toBe("");
  });
});
// [SCOPE 165 / T019] END
