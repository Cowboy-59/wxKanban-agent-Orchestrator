/**
 * SPEC-165 T037 (group B3) — the Project Agent entry point (main.ts), the unattended sessions'
 * environment (triage, Autopilot unit, pre-push review) and the bridge bundles (esbuild.mjs).
 * main.ts is driven for real with its room, connection record and agent-mode calls stood in for;
 * the SDK is stood in for through each runner's query seam; esbuild.mjs is run for real with a
 * temp directory as its working directory, so the bundles land there and nothing else is written.
 * No network, no database, no real session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { QueryFn } from "../../apps/remote-bridge/src/sdk-loader";
import { runTriage } from "../../apps/remote-bridge/src/triage-run";
import { createAutopilotUnitRunner } from "../../apps/remote-bridge/src/autopilot-unit-runner";

// [SCOPE 165 / T037] BEGIN — main.ts heartbeat payload and Session Line audit option (FR-003, FR-011)
type B3Heartbeat = () => Promise<Record<string, unknown>>;
type B3BridgeOpts = { sessionAudit?: (body: { action: string; senderUserId: string }) => Promise<void> };

const b3Main = vi.hoisted(() => ({
  bridgeOpts: undefined as undefined | { sessionAudit?: (body: { action: string; senderUserId: string }) => Promise<void> },
  heartbeat: undefined as undefined | (() => Promise<Record<string, unknown>>),
  audits: [] as unknown[],
  connectFails: false,
  ran: undefined as undefined | (() => void),
}));

const B3_EVENTS = ["uncaughtException", "unhandledRejection", "exit", "SIGINT", "SIGTERM", "SIGBREAK"] as const;
const B3_ENV_KEYS = [
  "WXKANBAN_REPO_ROOT",
  "WXKANBAN_SHARE_STATUS",
  "WXKANBAN_PROJECT_NAME",
  "WXKANBAN_STOP_ON_STDIN_CLOSE",
  "YAPPCHATT_DISPLAY_NAME",
] as const;

function b3StubMainOutsideWorld(): void {
  vi.doMock("../../apps/remote-bridge/src/bridge", () => ({
    RemoteBridge: class {
      constructor(opts: B3BridgeOpts) {
        b3Main.bridgeOpts = opts;
      }
      connectionState() {
        return "idle";
      }
      waitingQuestion() {
        return null;
      }
      roomLinkState() {
        return { roomLink: "connected" };
      }
      async run() {
        b3Main.ran?.();
      }
      async shutdown() {
        /* noop */
      }
      async reportCrash() {
        /* noop */
      }
    },
  }));
  vi.doMock("../../apps/remote-bridge/src/agent-mode", () => ({
    WORKTREE_LOCKED: "worktree_locked",
    readProjectAgentConfig: () => ({
      appBaseUrl: "https://app.example.test",
      projectToken: "kit-token",
      supervisor: "KAIN",
      mcpUrl: "https://mcp.example.test",
    }),
    acquireWorktreeLock: () => ({ release: () => undefined }),
    connectProjectAgent: async () => {
      if (b3Main.connectFails) throw new Error("remote not allowed");
      return {
        projectName: "wxKanban",
        conversationId: "conv-0000-0000",
        yappchattToken: "room-token",
        operatorEmail: "agent@example.test",
        agentName: "PROJECT-AGENT",
        projectId: "p-1",
        mcpToken: "mcp-token",
        mcpExpiresAt: "2099-01-01T00:00:00.000Z",
      };
    },
    assertDistinctTag: () => undefined,
    refusalCode: () => "remote_not_allowed",
    refusedLine: (code: string) => `[project-agent] refused ${code}`,
  }));
  vi.doMock("../../apps/remote-bridge/src/connection-record", () => ({
    AgentAlreadyConnectedError: class extends Error {
      readonly code = "agent_already_connected";
    },
    ConnectionRecord: class {
      async open() {
        return true;
      }
      startHeartbeat(build: B3Heartbeat) {
        b3Main.heartbeat = build;
      }
      async audit(body: unknown) {
        b3Main.audits.push(body);
      }
      async close() {
        /* noop */
      }
    },
  }));
}

/** What main handed the bridge, read fresh (no narrowing from an earlier reset). */
function b3CapturedBridgeOpts(): B3BridgeOpts | undefined {
  return b3Main.bridgeOpts;
}

/** Imports main.ts (which runs main()) and waits until main reaches bridge.run(). */
async function b3RunMain(): Promise<void> {
  const reached = new Promise<void>((r) => {
    b3Main.ran = r;
  });
  await import("../../apps/remote-bridge/src/main");
  await reached;
}

function b3WriteState(root: string, state: "idle" | "working"): string {
  mkdirSync(join(root, ".wxai"), { recursive: true });
  const path = join(root, ".wxai", "session-state.json");
  writeFileSync(path, JSON.stringify({ state, origin: "local", at: new Date().toISOString() }));
  return path;
}

describe("SPEC-165 T037 B3: main.ts heartbeat and Session Line audit", () => {
  let root: string;
  const savedEnv: Partial<Record<(typeof B3_ENV_KEYS)[number], string | undefined>> = {};
  const savedListeners = new Map<string, Set<(...args: unknown[]) => void>>();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "session-line-main-"));
    for (const k of B3_ENV_KEYS) savedEnv[k] = process.env[k];
    for (const k of B3_ENV_KEYS) delete process.env[k];
    process.env.WXKANBAN_REPO_ROOT = root;
    for (const ev of B3_EVENTS) savedListeners.set(ev, new Set(process.listeners(ev as NodeJS.Signals) as Array<(...a: unknown[]) => void>));
    b3Main.bridgeOpts = undefined;
    b3Main.heartbeat = undefined;
    b3Main.audits.length = 0;
    b3Main.connectFails = false;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.resetModules();
    b3StubMainOutsideWorld();
  });

  afterEach(() => {
    for (const ev of B3_EVENTS) {
      const before = savedListeners.get(ev) ?? new Set();
      for (const l of process.listeners(ev as NodeJS.Signals) as Array<(...a: unknown[]) => void>) {
        if (!before.has(l)) process.removeListener(ev, l);
      }
    }
    vi.doUnmock("../../apps/remote-bridge/src/bridge");
    vi.doUnmock("../../apps/remote-bridge/src/agent-mode");
    vi.doUnmock("../../apps/remote-bridge/src/connection-record");
    vi.resetModules();
    vi.restoreAllMocks();
    for (const k of B3_ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("TC-FN-060: the agent heartbeat payload carries sessionState read from the session state file", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit);
    const statePath = b3WriteState(root, "working");
    await b3RunMain();
    expect(exit).not.toHaveBeenCalled();
    const build = b3Main.heartbeat;
    expect(build).toBeDefined();

    // Step 1: sharing on (WXKANBAN_SHARE_STATUS unset), the state file reads working.
    const first = await (build as B3Heartbeat)();
    expect(first.sessionState).toBe("working");
    expect(first.sharing).toBe(true);

    // Step 2: no state file, no sessionState.
    unlinkSync(statePath);
    const second = await (build as B3Heartbeat)();
    expect(second.sessionState).toBeUndefined();
    expect(second.sharing).toBe(true);

    // With a record, the sessionAudit option files through it.
    const body = { action: "agent.status.read", command: "summary", senderUserId: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b" };
    await b3Main.bridgeOpts?.sessionAudit?.(body);
    expect(b3Main.audits).toEqual([body]);

    // Step 3: no connection record (the connect failed; process.exit is stood in for so main goes on).
    vi.resetModules();
    b3Main.bridgeOpts = undefined;
    b3Main.heartbeat = undefined;
    b3Main.connectFails = true;
    await b3RunMain();
    expect(exit).toHaveBeenCalledWith(4);
    expect(b3Main.heartbeat).toBeUndefined();
    const audit = b3CapturedBridgeOpts()?.sessionAudit;
    expect(audit).toBeDefined();
    await expect(audit?.(body)).rejects.toThrow("no connection record");
    // Postcondition: no network call — every outward call went to a stand-in; only the first record saw an audit.
    expect(b3Main.audits).toHaveLength(1);
  });
});
// [SCOPE 165 / T037] END

// [SCOPE 165 / T037] BEGIN — unattended sessions start with WXAI_REMOTE=1 (FR-005)
describe("SPEC-165 T037 B3: triage, Autopilot unit and review sessions run as WXAI_REMOTE=1", () => {
  let repo: string;
  let flagsBefore: { remote: string | undefined; unattended: string | undefined };

  beforeEach(() => {
    // The child env is the parent env plus the flags: clear them here so only the code under test can set them.
    flagsBefore = { remote: process.env.WXAI_REMOTE, unattended: process.env.WXAI_UNATTENDED };
    delete process.env.WXAI_REMOTE;
    delete process.env.WXAI_UNATTENDED;
    repo = mkdtempSync(join(tmpdir(), "session-line-remote-env-"));
    mkdirSync(join(repo, ".claude", "agents"), { recursive: true });
    writeFileSync(join(repo, ".claude", "agents", "feedback-triage.md"), "---\nname: feedback-triage\n---\n\nTriage.\n");
  });

  afterEach(() => {
    if (flagsBefore.remote === undefined) delete process.env.WXAI_REMOTE;
    else process.env.WXAI_REMOTE = flagsBefore.remote;
    if (flagsBefore.unattended === undefined) delete process.env.WXAI_UNATTENDED;
    else process.env.WXAI_UNATTENDED = flagsBefore.unattended;
    vi.doUnmock("../../apps/remote-bridge/src/sdk-loader");
    vi.resetModules();
    rmSync(repo, { recursive: true, force: true });
  });

  /** A stand-in SDK query: records the options and ends the stream with a result. */
  function recordingQuery(seen: Options[]): QueryFn {
    return ((params: { prompt: unknown; options?: Options }) => {
      seen.push(params.options as Options);
      return (async function* () {
        yield { type: "result", subtype: "success" };
      })();
    }) as unknown as QueryFn;
  }

  it("TC-SEC-026-N1: triage and autopilot unit sessions start with WXAI_REMOTE=1", async () => {
    // Step 1: one triage pass.
    const triageSeen: Options[] = [];
    await runTriage({
      repoRoot: repo,
      trigger: "06:00",
      mcpUrl: "https://mcp.example.test/",
      mcpToken: "tok",
      notify: () => undefined,
      logRouting: async () => undefined,
      query: recordingQuery(triageSeen),
    });
    expect(triageSeen).toHaveLength(1);
    expect(triageSeen[0].env?.WXAI_REMOTE).toBe("1");
    expect(triageSeen[0].env?.WXAI_UNATTENDED).toBe("1");

    // Step 2: one Autopilot unit.
    const unitSeen: Options[] = [];
    const runUnit = createAutopilotUnitRunner({
      repoRoot: repo,
      mcpUrl: "https://mcp.example.test/",
      mcpToken: "tok",
      query: recordingQuery(unitSeen),
    });
    await runUnit({ num: "900", title: "Env check" }, { resolveGate: async () => undefined });
    expect(unitSeen).toHaveLength(1);
    expect(unitSeen[0].env?.WXAI_REMOTE).toBe("1");
    expect(unitSeen[0].env?.WXAI_UNATTENDED).toBe("1");

    // The item's source line: the pre-push review session (push-gate.ts runReview) too.
    const reviewSeen: Options[] = [];
    vi.resetModules();
    vi.doMock("../../apps/remote-bridge/src/sdk-loader", () => ({
      loadAgentSdk: async () => ({
        query: (params: { prompt: unknown; options?: Options }) => {
          reviewSeen.push(params.options as Options);
          const gen = (async function* () {
            yield { type: "result", subtype: "success", result: "Reviewed.\nVERDICT: CLEAN" };
          })();
          return Object.assign(gen, { close: () => undefined });
        },
      }),
    }));
    const { runReview } = await import("../../apps/remote-bridge/src/push-gate");
    const verdict = await runReview(repo);
    expect(verdict.clean).toBe(true);
    expect(reviewSeen).toHaveLength(1);
    expect(reviewSeen[0].env?.WXAI_REMOTE).toBe("1");
  });
});
// [SCOPE 165 / T037] END

// [SCOPE 165 / T037] BEGIN — zod is bundled into the bridge bundles (FR-004)
const B3_AGENT_ROOT = resolve(__dirname, "..", "..");

describe("SPEC-165 T037 B3: the bridge bundles carry zod", () => {
  let out: string;

  beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), "session-line-build-"));
  });

  afterEach(() => {
    rmSync(out, { recursive: true, force: true });
  });

  it("TC-FN-305: esbuild.mjs bundles zod into the bridge bundles: no require of zod left, the zod code is inside", () => {
    // esbuild.mjs builds relative to its working directory: a temp dir whose apps/ points at the
    // real source, so the real build config runs and dist/ is written under the temp dir only.
    symlinkSync(join(B3_AGENT_ROOT, "apps"), join(out, "apps"), "dir");
    const run = spawnSync(process.execPath, [join(B3_AGENT_ROOT, "esbuild.mjs")], { cwd: out, encoding: "utf8", timeout: 60_000 });
    expect(run.status).toBe(0);

    const bundle = (name: string) => readFileSync(join(out, "dist", `${name}.cjs`), "utf8").split("\n");
    const requiresZod = /require\(["']zod(?:\/[^"']*)?["']\)/;
    // Step 1: no line requires zod in any of the three bridge bundles.
    for (const name of ["remote-bridge", "transfer-to-agent", "agent-command"]) {
      expect(existsSync(join(out, "dist", `${name}.cjs`))).toBe(true);
      expect(bundle(name).filter((l) => requiresZod.test(l))).toHaveLength(0);
    }
    // Step 2: the zod code itself is inside the bundles that schema-check.
    for (const name of ["remote-bridge", "agent-command"]) {
      expect(bundle(name).filter((l) => l.includes("ZodError")).length).toBeGreaterThanOrEqual(1);
    }
  }, 90_000);
});
// [SCOPE 165 / T037] END
