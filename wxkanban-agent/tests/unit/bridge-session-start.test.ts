/**
 * [SCOPE 163 / T012] The bridge reads a K.A.I.N. Session Start marker before every gate
 * (SPEC-163 FR-009, Amendment A / DQ-09). A marker never answers a waiting list; a person's
 * "session start" is ordinary text; a replayed marker starts nothing. DB-free, network-free.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type RoomMsg = { id: string; from: string; text: string; ts: number; isAgent?: boolean; replayed?: boolean };
const room = vi.hoisted(() => ({
  handlers: undefined as undefined | { onStatus: (s: string) => void; onMessage: (m: RoomMsg) => void },
  posts: [] as string[],
}));
const sent = vi.hoisted(() => [] as string[]);
const go = vi.hoisted(() => ({ confirmed: 0, awaiting: true }));
const settings = vi.hoisted(() => ({ allowRemote: true as boolean | undefined, fail: false }));

vi.mock("../../core/yappchatt", () => ({
  resolveYappchattConfig: () => ({ config: {}, user: { email: "agent@example.test", displayName: "Agent" } }),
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
      return `[wxKanban] ${text}`;
    }
    dispose() {}
  },
}));
vi.mock("../../apps/remote-bridge/src/session", () => ({
  BridgeSession: class {
    get id() {
      return "sess-1";
    }
    async start() {}
    send(t: string) {
      sent.push(t);
    }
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
  readyLine: (p: string) => `[bridge] ready project=${p}`,
  fetchProjectAgentSettings: async () => {
    if (settings.fail) throw new Error("unreachable");
    return { allowRemote: settings.allowRemote };
  },
}));
vi.mock("../../apps/remote-bridge/src/autopilot-schedule", () => ({
  AutopilotSchedule: class {
    async start() {}
    get isAwaitingGo() {
      return go.awaiting;
    }
    get pendingScopes() {
      return go.awaiting ? [{ num: "200", title: "First", stage: "implementation" }] : undefined;
    }
    confirmGo() {
      go.confirmed += 1;
      go.awaiting = false;
      return [];
    }
  },
}));

import { RemoteBridge } from "../../apps/remote-bridge/src/bridge";
import { SESSION_START_LABEL, SESSION_START_LINES } from "../../apps/remote-bridge/src/kain-session-start";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// [SCOPE 163 / T012] BEGIN — test helper: a connected project-agent bridge supervised by KAIN
async function bridge(): Promise<RemoteBridge> {
  const b = new RemoteBridge({
    projectName: "wxKanban",
    cwd: mkdtempSync(join(tmpdir(), "wx-session-start-")),
    agent: { name: "PROJECT-AGENT", projectId: "p-1", mcpUrl: "https://mcp.test", mcpToken: "tok" },
    supervisor: "KAIN",
    projectAgentConfig: { mcpUrl: "https://mcp.test" } as never,
  });
  await b.run();
  room.handlers?.onStatus("connected");
  return b;
}
// [SCOPE 163 / T012] END

const kain = (text: string, replayed = false) =>
  room.handlers?.onMessage({ id: String(Math.random()), from: "Agent", text: `[KAIN] ${text}`, ts: Date.now(), isAgent: true, replayed });
const person = (text: string) => room.handlers?.onMessage({ id: String(Math.random()), from: "Andy", text, ts: Date.now() });
const tick = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  sent.length = 0;
  room.posts.length = 0;
  go.confirmed = 0;
  go.awaiting = true;
  settings.allowRemote = true;
  settings.fail = false;
});

describe("K.A.I.N. Session Start at the bridge", () => {
  it("never answers a waiting list: refused as already running, the list still waits", async () => {
    await bridge();
    kain("SESSION START: go");
    await tick();
    expect(go.confirmed).toBe(0);
    expect(go.awaiting).toBe(true);
    expect(sent.some((s) => s.includes(SESSION_START_LABEL))).toBe(false);
    expect(room.posts.some((p) => p.includes(SESSION_START_LINES.session_already_running))).toBe(true);
  });

  it("idle with Allow remote on: the session gets the labelled text", async () => {
    await bridge();
    go.awaiting = false;
    kain("SESSION START: fix the login page");
    await tick();
    expect(sent).toContain(`${SESSION_START_LABEL}\nfix the login page`);
    expect(room.posts.some((p) => p.includes(SESSION_START_LINES.start_text))).toBe(true);
  });

  it("Allow remote off, or unreadable, refuses and starts nothing", async () => {
    await bridge();
    go.awaiting = false;
    settings.allowRemote = false;
    kain("SESSION START: x");
    await tick();
    settings.fail = true;
    kain("SESSION START: y");
    await tick();
    expect(sent.some((s) => s.includes(SESSION_START_LABEL))).toBe(false);
    expect(room.posts.filter((p) => p.includes(SESSION_START_LINES.remote_not_allowed))).toHaveLength(2);
  });

  it("a replayed marker starts nothing and posts nothing", async () => {
    await bridge();
    go.awaiting = false;
    const before = room.posts.length;
    kain("SESSION START: x", true);
    await tick();
    expect(sent).toHaveLength(0);
    expect(room.posts.length).toBe(before);
  });

  it("a person's \"session start\" is ordinary text, not the marker", async () => {
    await bridge();
    go.awaiting = false;
    person("SESSION START: from a person");
    await tick();
    expect(sent.some((s) => s.includes(SESSION_START_LABEL))).toBe(false);
    expect(room.posts.some((p) => p.includes("Session Start"))).toBe(false);
  });
});
