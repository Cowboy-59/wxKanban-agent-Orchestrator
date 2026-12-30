/**
 * SPEC-093 T030 (FR-025): the Project Agent carries out the Context Engine's restart request, after
 * the turn, with its own options, and one line says so. No real session and no real profile folder.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// [SCOPE 093 / T030] BEGIN — a room, an SDK that records what it is started with, and a planted engine
interface Started {
  options: Record<string, unknown>;
  closed: boolean;
  emit(msg: Record<string, unknown>): void;
}
interface RoomPost {
  id: string;
  from: string;
  text: string;
  ts: number;
  isAgent?: boolean;
  authorId?: string;
}

const room = vi.hoisted(() => ({
  posts: [] as string[],
  handlers: undefined as undefined | { onStatus(s: string): void; onMessage(m: RoomPost): void },
}));
const sdk = vi.hoisted(() => ({ started: [] as Started[] }));

vi.mock("../../core/yappchatt", () => ({
  resolveYappchattConfig: () => ({ config: {}, user: { email: "a@example.com", displayName: "KAIN" } }),
  YappchattClient: class {
    constructor(_c: unknown, _u: unknown, h: typeof room.handlers) {
      room.handlers = h;
    }
    async start() {
      /* connected by the test */
    }
    async send(text: string) {
      room.posts.push(text);
      return true;
    }
    formatOutgoing(text: string) {
      return text;
    }
    dispose() {
      /* noop */
    }
  },
}));

vi.mock("../../apps/remote-bridge/src/sdk-loader", () => ({
  loadAgentSdk: async () => ({
    query: ({ options }: { options: Record<string, unknown> }) => {
      const waiting: Array<Record<string, unknown>> = [];
      let wake: () => void = () => undefined;
      const run: Started = {
        options,
        closed: false,
        emit: (msg) => {
          waiting.push(msg);
          wake();
        },
      };
      sdk.started.push(run);
      async function* stream() {
        for (;;) {
          while (waiting.length) yield waiting.shift();
          if (run.closed) throw new Error("stream closed");
          await new Promise<void>((r) => (wake = r));
        }
      }
      return Object.assign(stream(), {
        close: () => {
          run.closed = true;
          wake();
        },
        interrupt: async () => undefined,
      });
    },
  }),
}));

vi.mock("../../apps/remote-bridge/src/agent-mode", () => ({
  readyLine: (name: string) => `[ready] ${name}`,
  recordOverride: async () => ({ ok: true, detail: "" }),
  refreshMcpToken: async () => ({ token: "t", expiresAt: "" }),
}));

// The kit's Function-built import() does not run inside Vitest, so the bridge's own instance gets
// the same engine file through Vitest's import. loadRestartEngine itself is run in plain Node below.
vi.mock("../../apps/remote-bridge/src/engine-restart", async (original) => {
  const real = await original<typeof import("../../apps/remote-bridge/src/engine-restart")>();
  const engine = (await import("../../../_wxAI/engine/restart.mjs" as string)) as import("../../apps/remote-bridge/src/engine-restart").RestartEngine;
  return {
    ...real,
    EngineRestart: class extends real.EngineRestart {
      constructor(host: import("../../apps/remote-bridge/src/engine-restart").RestartHost) {
        super({ loadEngine: async () => engine, ...host });
      }
    },
  };
});

import { RemoteBridge } from "../../apps/remote-bridge/src/bridge";
import { EngineRestart, RESTART_QUIET_MS, type RestartRequest } from "../../apps/remote-bridge/src/engine-restart";

const ENGINE = resolve(__dirname, "../../../_wxAI/engine");
const AGENT = { name: "PROJECT-AGENT", projectId: "p-1", mcpUrl: "https://mcp.test", mcpToken: "tok" };
const restarted = () => room.posts.filter((p) => p.includes("restarted with a clean context"));
// [SCOPE 093 / T030] END

// [SCOPE 093 / T030] BEGIN — the whole way: Stop hook, request, bridge, fresh session, state put back
describe("the Project Agent restarts a session at a task boundary", () => {
  let base = "";
  let cwd = "";
  let bridge: RemoteBridge | undefined;
  const lookup = vi.fn(async (id: string) => (id === "u-andy" ? { approver: true, name: "Andy" } : { approver: false }));

  const hook = (file: string, input: Record<string, unknown>): string => {
    const r = spawnSync(process.execPath, [join(cwd, "_wxAI", "engine", ...file.split("/"))], {
      cwd,
      encoding: "utf8",
      input: JSON.stringify({ cwd, ...input }),
      env: { PATH: process.env.PATH ?? "", HOME: base, USERPROFILE: base, WXAI_HOME: base, CLAUDE_PROJECT_DIR: cwd, WXAI_REMOTE: "1" },
    });
    expect(r.status).toBe(0);
    return r.stdout;
  };

  /** What Claude Code does at the end of a turn that made a commit with the context 60% full. */
  const stopHook = (sessionId: string): void => {
    const transcript = join(base, "transcript.jsonl");
    const rows = [
      { type: "user", message: { content: "go" } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git commit -m x" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "[main 1] x" }] } },
      { type: "assistant", message: { model: "m", content: [], usage: { input_tokens: 120_000 } } },
    ];
    writeFileSync(transcript, rows.map((r) => JSON.stringify(r)).join("\n"));
    hook("hooks/stop.mjs", { session_id: sessionId, transcript_path: transcript, background_tasks: [] });
  };

  const settle = () => vi.advanceTimersByTimeAsync(20).then(() => new Promise((r) => setImmediate(r)));
  const endTurn = async (n: number, subtype = "success"): Promise<void> => {
    sdk.started[n]?.emit({ type: "result", subtype });
    // The engine module is loaded from disk: give the real event loop a few rounds.
    for (let i = 0; i < 10; i++) await settle();
  };
  const say = (text: string, extra: Partial<RoomPost> = {}) => room.handlers?.onMessage({ id: `m${Math.random()}`, from: "Andy", text, ts: Date.now(), authorId: "u-andy", ...extra });

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), "engine-restart-"));
    cwd = join(base, "project");
    mkdirSync(join(cwd, ".git"), { recursive: true });
    mkdirSync(join(cwd, ".wxai"));
    cpSync(ENGINE, join(cwd, "_wxAI", "engine"), { recursive: true });
    vi.stubEnv("WXAI_HOME", base);
    vi.stubEnv("WXAI_ENGINE", "");
    const state = spawnSync(process.execPath, [join(cwd, "_wxAI", "engine", "cli.mjs"), "state", "--work", "SPEC-093", "--next", "T031 status file"], { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: base, WXAI_HOME: base } });
    expect(state.status).toBe(0);
    room.posts.length = 0;
    sdk.started.length = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    bridge = new RemoteBridge({ projectName: "x", cwd, model: "model-a", agent: AGENT, approverLookup: lookup as never });
    await bridge.run();
    room.handlers?.onStatus("connected");
    await settle();
    sdk.started[0]?.emit({ type: "system", subtype: "init", session_id: "s-1" });
    await settle();
  });
  afterEach(async () => {
    await bridge?.shutdown();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it("with no developer action, with the same options, one line in the room, and the state in the new session", async () => {
    stopHook("s-1");
    await endTurn(0);
    expect(sdk.started).toHaveLength(1); // not before the quiet time is over
    await vi.advanceTimersByTimeAsync(RESTART_QUIET_MS);
    await settle();
    expect(sdk.started).toHaveLength(2);
    expect(sdk.started[0]?.closed).toBe(true);
    const plain = (o: Record<string, unknown> | undefined) => ({ ...o, hooks: undefined });
    expect(plain(sdk.started[1]?.options)).toEqual(plain(sdk.started[0]?.options));
    expect(sdk.started[1]?.options).toMatchObject({ cwd, model: "model-a" });
    expect(sdk.started[1]?.options["resume"]).toBeUndefined();
    expect(restarted()).toHaveLength(1);
    expect(room.posts.some((p) => p.includes("stream error"))).toBe(false);
    expect(hook("hooks/session-start.mjs", { session_id: "s-2", source: "startup" })).toContain("T031 status file");
  });

  it("does nothing without a request, after a turn that failed, or for another session's request", async () => {
    await endTurn(0);
    stopHook("s-other");
    await endTurn(0);
    stopHook("s-1");
    await endTurn(0, "error_during_execution");
    await vi.advanceTimersByTimeAsync(RESTART_QUIET_MS * 2);
    expect(sdk.started).toHaveLength(1);
  });

  it("a message during the quiet time, or one already waiting in the SDK, keeps the session", async () => {
    stopHook("s-1");
    await endTurn(0);
    say("one more thing");
    await vi.advanceTimersByTimeAsync(RESTART_QUIET_MS * 2);
    expect(sdk.started).toHaveLength(1);
    await endTurn(0);
    sdk.started[0]?.emit({ type: "system", subtype: "init", session_id: "s-1" });
    await vi.advanceTimersByTimeAsync(RESTART_QUIET_MS * 2);
    expect(sdk.started).toHaveLength(1);
  });

  it("a notice that trails the finished turn does not hold the restart back", async () => {
    stopHook("s-1");
    await endTurn(0);
    sdk.started[0]?.emit({ type: "system", subtype: "status", session_id: "s-1" });
    await vi.advanceTimersByTimeAsync(RESTART_QUIET_MS);
    await settle();
    expect(sdk.started).toHaveLength(2);
  });

  it("ask first: nothing restarts without a checked person's yes", async () => {
    writeFileSync(join(cwd, ".wxai", "engine.json"), JSON.stringify({ restart: "ask" }));
    stopHook("s-1");
    await endTurn(0);
    await vi.advanceTimersByTimeAsync(RESTART_QUIET_MS * 3);
    expect(room.posts.filter((p) => p.includes('"restart yes"'))).toHaveLength(1);
    expect(sdk.started).toHaveLength(1);
    say("restart yes", { authorId: "u-stranger" });
    await settle();
    expect(sdk.started).toHaveLength(1);
    say("Restart yes");
    await settle();
    expect(sdk.started).toHaveLength(2);
    expect(restarted()).toHaveLength(1);
  });

  it("the built file loads the project's own engine in plain Node, and gets none where there is none", async () => {
    const out = join(base, "engine-restart.cjs");
    await build({ entryPoints: [resolve(__dirname, "../../apps/remote-bridge/src/engine-restart.ts")], outfile: out, bundle: true, platform: "node", format: "cjs", target: "node20" });
    const script = join(base, "load.cjs");
    writeFileSync(script, `const m = require(${JSON.stringify(out)});
(async () => {
  const engine = await m.loadRestartEngine(process.argv[2]);
  const none = await m.loadRestartEngine(process.argv[3]);
  process.stdout.write([typeof engine.readRequest, typeof engine.takeRequest, String(none)].join());
})();`);
    const r = spawnSync(process.execPath, [script, cwd, base], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: base, WXAI_HOME: base } });
    expect(r.stdout).toBe("function,function,null");
  });
});
// [SCOPE 093 / T030] END

// [SCOPE 093 / T030] BEGIN — the rules on their own
describe("EngineRestart", () => {
  const request = (mode: RestartRequest["mode"]): RestartRequest => ({ at: 1, fill: 60, mode });
  function make(mode: RestartRequest["mode"] = "auto", over: { idle?: () => boolean; take?: () => RestartRequest | null; read?: () => RestartRequest | null } = {}) {
    const calls: string[] = [];
    const session = { id: "s-1", activity: 3 };
    const unit = new EngineRestart({
      root: () => "/x",
      session: () => session,
      idle: over.idle ?? (() => true),
      restart: () => void calls.push("restart"),
      post: (t) => void calls.push(`post:${t}`),
      log: (l) => void calls.push(`log:${l}`),
      loadEngine: async () => ({ readRequest: over.read ?? (() => request(mode)), takeRequest: over.take ?? (() => request(mode)) }),
      quietMs: 1,
    });
    return { unit, calls, after: () => new Promise((r) => setTimeout(r, 15)) };
  }

  it("does not restart while the agent is busy with a gate, a turn or an Autopilot run", async () => {
    const { unit, calls, after } = make("auto", { idle: () => false });
    await unit.turnEnded();
    await after();
    expect(calls).toEqual([]);
  });

  it("does not restart when the request cannot be taken", async () => {
    const gone = make("auto", { take: () => null });
    await gone.unit.turnEnded();
    await gone.after();
    expect(gone.calls).toEqual([]);
    const broken = make("auto", { take: () => { throw new Error("disk"); } });
    await broken.unit.turnEnded();
    await broken.after();
    expect(broken.calls).toEqual(["log:[engine] restart not carried out: disk"]);
  });

  // T040: this read runs in a timer, where a throw would end the whole Project Agent process.
  it("logs a request that cannot be read after the quiet time, and goes on", async () => {
    let reads = 0;
    const { unit, calls, after } = make("auto", {
      read: () => {
        if (++reads > 1) throw new Error("disk");
        return request("auto");
      },
    });
    await unit.turnEnded();
    await after();
    expect(reads).toBe(2);
    expect(calls).toEqual(["log:[engine] restart not carried out: disk"]);
  });

  it("a yes counts only for a question that was asked, and only in these words", async () => {
    const { unit, calls, after } = make("ask");
    expect(unit.isYes("restart yes")).toBe(false);
    await unit.turnEnded();
    await after();
    expect(unit.isYes("yes")).toBe(false);
    expect(unit.isYes(" RESTART YES ")).toBe(true);
    unit.confirmed();
    unit.confirmed();
    expect(calls.filter((c) => c === "restart")).toHaveLength(1);
  });
});
// [SCOPE 093 / T030] END
