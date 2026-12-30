// [SCOPE 148 / T017] BEGIN — the bridge gives an Autopilot Worker the relay, never the bound token (SPEC-148 FR-016)
/**
 * Drives the real "go" path of the bridge with the room, the schedule and the Worker's worktree
 * stubbed, and a real HTTP server standing in for the MCP. What a Worker step is given is then
 * used for a real call: it must reach the MCP with the agent's token, the Worker must never have
 * that token, and the relay must be gone when the run ends.
 */
import { createServer } from "http";
import { mkdtempSync, rmSync } from "fs";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const room = vi.hoisted(() => ({
  posts: [] as string[],
  handlers: undefined as
    | undefined
    | {
        onStatus: (s: string) => void;
        onMessage: (m: { id: string; from: string; text: string; ts: number; isAgent?: boolean }) => void;
      },
}));

vi.mock("../../core/yappchatt", () => ({
  resolveYappchattConfig: () => ({ config: {}, user: { email: "owner@example.test", displayName: "KAIN" } }),
  YappchattClient: class {
    constructor(_c: unknown, _u: unknown, h: typeof room.handlers) {
      room.handlers = h;
    }
    async start() {}
    async send(text: string) {
      room.posts.push(text);
      return true;
    }
    formatOutgoing(text: string) {
      return `[KAIN] ${text}`;
    }
    dispose() {}
  },
}));

vi.mock("../../apps/remote-bridge/src/session", () => ({
  BridgeSession: class {
    get id() {
      return "sess-123";
    }
    async start() {}
    send(_t: string) {}
    stop() {}
    async interrupt() {}
  },
}));

vi.mock("../../apps/remote-bridge/src/push-gate", () => ({
  runReview: async () => ({ clean: true, summary: "clean" }),
  gitTarget: async () => ({ remote: "origin", branch: "main" }),
  gitPush: async () => ({ ok: true, output: "" }),
}));

vi.mock("../../apps/remote-bridge/src/agent-mode", () => ({
  recordOverride: async () => ({ ok: true, detail: "" }),
  readyLine: (projectName: string) => `[bridge] ready project=${projectName}`,
}));

const schedule = vi.hoisted(() => ({ awaiting: true }));
vi.mock("../../apps/remote-bridge/src/autopilot-schedule", () => ({
  AutopilotSchedule: class {
    async start() {}
    get isAwaitingGo() {
      return schedule.awaiting;
    }
    get pendingScopes() {
      return schedule.awaiting ? [{ num: "200", title: "First scope", stage: "implementation" }] : undefined;
    }
    confirmGo() {
      if (!schedule.awaiting) return undefined;
      schedule.awaiting = false;
      return [{ num: "200", title: "First scope", stage: "implementation" }];
    }
  },
}));

// What each Worker step was told to call, and what a real call with it did while the run was on.
const steps = vi.hoisted(
  () => [] as Array<{ mcpUrl: string; mcpToken: string; withSecret: number; withoutSecret: number }>,
);
vi.mock("../../apps/remote-bridge/src/autopilot-unit-runner", async () => {
  const actual = await vi.importActual<typeof import("../../apps/remote-bridge/src/autopilot-unit-runner")>(
    "../../apps/remote-bridge/src/autopilot-unit-runner",
  );
  return {
    ...actual,
    createAutopilotUnitRunner: (opts: { mcpUrl: string; mcpToken: string }) => async () => {
      // The address is built the way the real runner builds it: base + "/mcp", bearer = mcpToken.
      const url = `${opts.mcpUrl.replace(/\/$/, "")}/mcp`;
      const withSecret = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${opts.mcpToken}` }, body: "{}" });
      const withoutSecret = await fetch(url, { method: "POST", body: "{}" });
      steps.push({ mcpUrl: opts.mcpUrl, mcpToken: opts.mcpToken, withSecret: withSecret.status, withoutSecret: withoutSecret.status });
      return { ok: true };
    },
  };
});

// The Worker's own worktree is not what this test is about: run the scope's runner where we stand.
vi.mock("../../apps/remote-bridge/src/autopilot-worktree", async () => {
  const actual = await vi.importActual<typeof import("../../apps/remote-bridge/src/autopilot-worktree")>(
    "../../apps/remote-bridge/src/autopilot-worktree",
  );
  return {
    ...actual,
    WorktreeService: class {
      cleanLeftovers() {
        return [];
      }
    },
  };
});
const workDir = vi.hoisted(() => ({ path: "" }));
vi.mock("../../apps/remote-bridge/src/autopilot-worker", async () => {
  const actual = await vi.importActual<typeof import("../../apps/remote-bridge/src/autopilot-worker")>(
    "../../apps/remote-bridge/src/autopilot-worker",
  );
  return {
    ...actual,
    loadModelRouter: async () => () => "test-model",
    createWorkerRunUnit:
      (opts: { makeRunner: (ctx: { cwd: string; model: string; signal: AbortSignal; activity: () => void }) => (unit: unknown, runOpts: unknown) => Promise<unknown> }) =>
      (unit: unknown, runOpts: unknown) =>
        opts.makeRunner({ cwd: workDir.path, model: "test-model", signal: new AbortController().signal, activity: () => undefined })(unit, runOpts),
  };
});

vi.mock("../../apps/remote-bridge/src/autopilot-skip", async () => {
  const actual = await vi.importActual<typeof import("../../apps/remote-bridge/src/autopilot-skip")>(
    "../../apps/remote-bridge/src/autopilot-skip",
  );
  return {
    ...actual,
    loadAutopilotState: () => ({ mode: "autopilot" as const, skips: [], units: [] }),
    saveAutopilotState: () => undefined,
  };
});

vi.mock("../../apps/remote-bridge/src/autopilot-pipeline", async () => {
  const actual = await vi.importActual<typeof import("../../apps/remote-bridge/src/autopilot-pipeline")>(
    "../../apps/remote-bridge/src/autopilot-pipeline",
  );
  return {
    ...actual,
    nodeDependentsResolver: () => async () => [],
    nodeLedgerResolver: () => async () => undefined,
    nodeLedgerWriter: () => async (_s: string, _q: string, decision: string) => ({ decision, ledgerId: "ledger-test-1" }),
  };
});

// The relay is the real one, except where a test makes its start fail.
const relaySwitch = vi.hoisted(() => ({ fail: false }));
vi.mock("../../apps/remote-bridge/src/mcp-relay", async () => {
  const actual = await vi.importActual<typeof import("../../apps/remote-bridge/src/mcp-relay")>(
    "../../apps/remote-bridge/src/mcp-relay",
  );
  return {
    ...actual,
    startMcpRelay: (opts: Parameters<typeof actual.startMcpRelay>[0]) =>
      relaySwitch.fail ? Promise.reject(new Error("listen EADDRNOTAVAIL 127.0.0.1")) : actual.startMcpRelay(opts),
  };
});

import { RemoteBridge } from "../../apps/remote-bridge/src/bridge";

// The stand-in MCP: accepts the agent's bound token only, and records the bearer of every call.
const mcpSeen: string[] = [];
const mcp = createServer((req, res) => {
  const auth = String(req.headers.authorization ?? "");
  mcpSeen.push(auth);
  req.resume();
  req.on("end", () => {
    res.writeHead(auth === "Bearer bound-token" ? 200 : 401, { "content-type": "application/json" });
    res.end("{}");
  });
});
let mcpUrl = "";

beforeAll(async () => {
  workDir.path = mkdtempSync(join(tmpdir(), "relay-bridge-"));
  await new Promise<void>((r) => mcp.listen(0, "127.0.0.1", r));
  mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => {
    mcp.close(() => r());
    mcp.closeAllConnections();
  });
  rmSync(workDir.path, { recursive: true, force: true });
});
beforeEach(() => {
  room.posts.length = 0;
  steps.length = 0;
  mcpSeen.length = 0;
  schedule.awaiting = true;
  relaySwitch.fail = false;
});

async function runOneScope(): Promise<void> {
  const bridge = new RemoteBridge({
    projectName: "wxKanban",
    cwd: workDir.path,
    agent: {
      name: "PROJECT-AGENT",
      projectId: "p-1",
      mcpUrl,
      mcpToken: "bound-token",
      mcpExpiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
    },
    supervisor: "KAIN",
    projectAgentConfig: { mcpUrl } as never,
  });
  await bridge.run();
  room.handlers?.onStatus("connected");
  room.handlers?.onMessage({ id: "m-1", from: "Andy", text: "go", ts: Date.now() });
  for (let i = 0; i < 200 && !room.posts.some((p) => p.startsWith("Autopilot: run ")); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("Autopilot Workers reach the MCP through the relay (SPEC-148 FR-016)", () => {
  it("a Worker step is given the relay and the run secret, and its call reaches the MCP on the agent's token", async () => {
    await runOneScope();

    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) {
      expect(step.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(step.mcpUrl).not.toBe(mcpUrl);
      expect(step.mcpToken).toMatch(/^[0-9a-f]{64}$/);
      expect(step.mcpToken).not.toBe("bound-token");
      expect(step.withSecret).toBe(200); // through the relay, to the MCP, accepted
      expect(step.withoutSecret).toBe(401); // refused by the relay
    }
    // Only the secret-bearing calls reached the MCP, each carrying the bound token and never the secret.
    expect(mcpSeen).toEqual(steps.map(() => "Bearer bound-token"));
    expect(room.posts.join("\n")).not.toContain(steps[0].mcpToken);
    expect(room.posts.join("\n")).not.toContain("bound-token");
  });

  it("the relay is gone when the run ends", async () => {
    await runOneScope();
    expect(steps.length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 20)); // the finally block closes it after the last post
    await expect(
      fetch(`${steps[0].mcpUrl}/mcp`, { method: "POST", headers: { authorization: `Bearer ${steps[0].mcpToken}` }, body: "{}" }),
    ).rejects.toThrow();
  });

  it("if the relay cannot start, the run still starts on the connect token and the room is told", async () => {
    relaySwitch.fail = true;
    await runOneScope();

    expect(steps.length).toBeGreaterThan(0);
    expect(steps[0].mcpUrl).toBe(mcpUrl);
    expect(steps[0].mcpToken).toBe("bound-token");
    const warning = room.posts.find((p) => p.includes("the MCP relay could not start"));
    expect(warning).toContain("Workers use the connect token and lose the MCP when it is renewed or expires.");
    expect(warning).not.toContain("bound-token");
  });
});
// [SCOPE 148 / T017] END
