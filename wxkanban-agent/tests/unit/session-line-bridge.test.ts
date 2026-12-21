/**
 * SPEC-165 T037 (group B3) — the bridge arms, routes to and stops the Session Line (FR-004,
 * FR-008, FR-012). A real RemoteBridge in project-agent mode with BOTH projectAgentConfig and
 * agent set; the room client, the bridged session, the push gate, agent-mode network calls, the
 * schedules and the project-knowledge publish are stubbed: no socket, no network, no database.
 * The Session Line, the Session Inbox and the outbox are the real units, on a temp repo root.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// [SCOPE 165 / T037] BEGIN — stubs for the outside world around a project-agent bridge (FR-004, FR-008, FR-012)
const room = vi.hoisted(() => ({
  posts: [] as string[],
  handlers: undefined as
    | undefined
    | {
        onStatus: (s: string, d?: string, l?: unknown) => void;
        onMessage: (m: { id: string; from: string; text: string; ts: number; isAgent?: boolean; authorId?: string }) => void;
      },
}));

vi.mock("../../core/yappchatt", () => ({
  ROOM_LINK_ALERT_FAILURES: 5,
  resolveYappchattConfig: () => ({ config: {}, user: { email: "agent@example.test", displayName: "KAIN" } }),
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
      return `[wxKanban] ${text}`;
    }
    dispose() {
      /* noop */
    }
  },
}));

const session = vi.hoisted(() => ({ sent: [] as string[] }));
vi.mock("../../apps/remote-bridge/src/session", () => ({
  BridgeSession: class {
    get id() {
      return "sess-1";
    }
    async start() {
      /* noop */
    }
    send(t: string) {
      session.sent.push(t);
    }
    stop() {
      /* noop */
    }
    async interrupt() {
      /* noop */
    }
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
  refreshMcpToken: async () => ({ token: "tok-2", expiresAt: "2099-01-01T00:00:00.000Z" }),
  lockPath: (repoRoot: string) => join(repoRoot, ".wxai", "remote-session.lock"),
  // The server's Allow remote switch, the only thing the Session Line gate asks.
  fetchProjectAgentSettings: async () => ({ allowRemote: true }),
}));

vi.mock("../../core/http/mcp-client", () => ({ resolveApiToken: () => null }));

vi.mock("../../apps/remote-bridge/src/triage-schedule", () => ({
  TriageSchedule: class {
    async start() {
      /* noop */
    }
    stop() {
      /* noop */
    }
    get isRunning() {
      return false;
    }
  },
}));
vi.mock("../../apps/remote-bridge/src/handoff-watch", () => ({
  HandoffWatcher: class {
    start() {
      /* noop */
    }
    stop() {
      /* noop */
    }
  },
}));
vi.mock("../../apps/remote-bridge/src/handoff-queue", () => ({
  HandoffQueue: class {
    start() {
      /* noop */
    }
    stop() {
      /* noop */
    }
    offer() {
      /* noop */
    }
  },
}));
vi.mock("../../apps/remote-bridge/src/autopilot-startup", async () => {
  const actual = await vi.importActual<typeof import("../../apps/remote-bridge/src/autopilot-startup")>(
    "../../apps/remote-bridge/src/autopilot-startup",
  );
  return { ...actual, fetchScopeStage: async () => undefined };
});
vi.mock("../../apps/remote-bridge/src/autopilot-schedule", () => ({
  AutopilotSchedule: class {
    async start() {
      /* noop */
    }
    get isAwaitingGo() {
      return false;
    }
    get pendingScopes() {
      return undefined;
    }
    confirmGo() {
      return undefined;
    }
  },
}));
// The knowledge publish would call the hosted MCP server: stood in for, nothing to post.
vi.mock("../../apps/remote-bridge/src/project-knowledge-docs", async () => {
  const actual = await vi.importActual<typeof import("../../apps/remote-bridge/src/project-knowledge-docs")>(
    "../../apps/remote-bridge/src/project-knowledge-docs",
  );
  return { ...actual, publishProjectKnowledge: async () => ({}), knowledgeRoomLine: () => null };
});

import { RemoteBridge } from "../../apps/remote-bridge/src/bridge";
import { SESSION_NEEDS_SENDER_LINE, type SessionAuditBody } from "../../apps/remote-bridge/src/session-line";
import {
  expiryLine,
  listInstructions,
  NO_SESSION_LINE,
  readInstruction,
  SESSION_OUTBOX_REL,
  writeInstruction,
} from "../../apps/remote-bridge/src/session-inbox";

const B3_AGENT = { name: "PROJECT-AGENT", projectId: "p-1", mcpUrl: "https://mcp.test", mcpToken: "tok" };
const B3_PERSON = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const B3_INSTRUCTION = "0193a1b2-0000-7000-8000-000000000001";
const b3Tick = () => new Promise((r) => setTimeout(r, 0));
const b3Settle = async (n = 10) => {
  for (let i = 0; i < n; i++) await b3Tick();
};

const b3Roots: string[] = [];
const b3Bridges: RemoteBridge[] = [];

/** A project-agent bridge (projectAgentConfig AND agent), room live, connect posts cleared. */
async function b3ConnectedBridge(
  sessionAudit?: (body: SessionAuditBody) => Promise<void>,
): Promise<{ b: RemoteBridge; root: string }> {
  const root = mkdtempSync(join(tmpdir(), "session-line-bridge-"));
  b3Roots.push(root);
  const b = new RemoteBridge({
    projectName: "wxKanban",
    cwd: root,
    agent: B3_AGENT,
    supervisor: "KAIN",
    projectAgentConfig: { mcpUrl: "https://mcp.test" } as never,
    sessionAudit,
  });
  b3Bridges.push(b);
  await b.run();
  room.handlers?.onStatus("connected", undefined, { roomLink: "connected", since: new Date().toISOString(), failures: 0 });
  await b3Settle();
  room.posts.length = 0;
  session.sent.length = 0;
  return { b, root };
}

const b3Person = (text: string, authorId: string) =>
  room.handlers?.onMessage({ id: String(Math.random()), from: "Tom", text, ts: Date.now(), authorId });

/** One reply record in the session outbox, as the Stop hook writes it. */
function b3WriteReply(root: string, name: string, text: string): string {
  const dir = join(root, SESSION_OUTBOX_REL);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(
    path,
    JSON.stringify({
      kind: "reply",
      instructionId: B3_INSTRUCTION,
      senderUserId: B3_PERSON,
      senderName: "Tom",
      head: "run the tests",
      text,
      at: new Date().toISOString(),
    }),
  );
  return path;
}

const b3Replies = () => room.posts.filter((p) => p.startsWith("↳ re:"));
// [SCOPE 165 / T037] END

// [SCOPE 165 / T037] BEGIN — the bridge builds, routes to and stops the Session Line (FR-004, FR-008, FR-012)
describe("SPEC-165 T037 B3: the project-agent bridge and its Session Line", () => {
  beforeEach(() => {
    room.posts.length = 0;
    session.sent.length = 0;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(async () => {
    for (const b of b3Bridges.splice(0)) await b.shutdown();
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const r of b3Roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  it("TC-FN-061: project-agent mode arms the Session Line: a person's help gets the command list ending in Allow remote is on", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { root } = await b3ConnectedBridge();

    // Step 1: room live; a person posts help.
    b3Person("help", B3_PERSON);
    await b3Settle();
    expect(room.posts).toHaveLength(1);
    const lines = room.posts[0].split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[lines.length - 1]).toBe("Allow remote is on.");
    // Step 2: nothing reached the session.
    expect(session.sent).toEqual([]);

    // Postcondition: the poll timer is armed (a reply record is posted within one 1 s poll) ...
    room.posts.length = 0;
    const replyPath = b3WriteReply(root, "0001-reply.json", "All 12 tests pass.");
    await vi.advanceTimersByTimeAsync(1_000);
    await b3Settle();
    expect(b3Replies()).toHaveLength(1);
    expect(b3Replies()[0]).toContain("All 12 tests pass.");
    expect(existsSync(replyPath)).toBe(false);
    // ... and so is the sweep timer (an instruction older than 4 hours is expired within one 60 s sweep).
    room.posts.length = 0;
    const old = writeInstruction(
      root,
      { text: "an old instruction", senderUserId: B3_PERSON, senderName: "Tom" },
      new Date(Date.now() - 5 * 60 * 60 * 1000),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await b3Settle();
    expect(room.posts).toContain(expiryLine(old));
    expect(listInstructions(root)).toEqual([]);
  });

  it("TC-FN-062: a person's room session text becomes one inbox instruction stamped with the room author's id", async () => {
    const { root } = await b3ConnectedBridge();

    // Step 1: deliver the room message from author <uuid A>.
    b3Person("session run the tests", B3_PERSON);
    await b3Settle();
    const files = listInstructions(root);
    expect(files).toHaveLength(1);
    const inst = readInstruction(files[0].path);
    expect(inst).not.toBeNull();
    expect(inst?.senderUserId).toBe(B3_PERSON);
    expect(inst?.text).toBe("run the tests");
    expect(inst?.senderName).toBe("Tom");
    // No local session holds the claim, so the room is told it is held.
    expect(room.posts).toEqual([NO_SESSION_LINE]);
    // Step 2: the bridged session got nothing.
    expect(session.sent).toEqual([]);
    // Postcondition: exactly one file in .wxai/session-inbox/ (the inbox's own listing).
    expect(readdirSync(join(root, ".wxai", "session-inbox")).filter((n) => n.endsWith(".json"))).toHaveLength(1);
  });

  it("TC-FN-062-N1: an agent-authored room session text gets the needs-sender line and writes nothing", async () => {
    const audit = vi.fn(async (_body: SessionAuditBody) => undefined);
    const { root } = await b3ConnectedBridge(audit);
    // The supervisor's tag is what lets an agent post through; the room's author id on it is ignored.
    room.handlers?.onMessage({
      id: "agent-1",
      from: "Agent",
      text: "[KAIN] session do it",
      ts: Date.now(),
      isAgent: true,
      authorId: B3_PERSON,
    });
    await b3Settle();

    // Step 1: the room post is the needs-sender line.
    expect(room.posts).toEqual([SESSION_NEEDS_SENDER_LINE]);
    // Step 2: nothing in the inbox.
    expect(listInstructions(root)).toEqual([]);
    // Postcondition: no audit row filed through the bridge's sessionAudit option.
    expect(audit).not.toHaveBeenCalled();
    expect(session.sent).toEqual([]);
  });

  it("TC-FN-063: session do it from the local command lane returns false and writes nothing", async () => {
    const { b, root } = await b3ConnectedBridge();

    // Step 1: the lane refuses it.
    expect(b.receiveLocalCommand("session do it")).toBe(false);
    await b3Settle();
    // Step 2: nothing to the session, nothing in the inbox.
    expect(session.sent).toEqual([]);
    expect(listInstructions(root)).toEqual([]);
    // Postcondition: no room post.
    expect(room.posts).toEqual([]);
  });

  it("TC-FN-064: shutdown stops the Session Line's outbox poll: a reply written later is not posted and stays on disk", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { b, root } = await b3ConnectedBridge();

    // Control: while the bridge runs, the poll does post a reply.
    b3WriteReply(root, "0001-before.json", "posted while running");
    await vi.advanceTimersByTimeAsync(1_000);
    await b3Settle();
    expect(b3Replies()).toHaveLength(1);

    // Step 1: shut down, then write a reply record and run the clock 2,000 ms.
    await b.shutdown();
    room.posts.length = 0;
    const after = b3WriteReply(root, "0002-after.json", "written after shutdown");
    await vi.advanceTimersByTimeAsync(2_000);
    await b3Settle();
    expect(b3Replies()).toEqual([]);
    // Step 2: the reply file is still in the outbox for the next agent.
    expect(readdirSync(join(root, SESSION_OUTBOX_REL))).toEqual(["0002-after.json"]);
    expect(existsSync(after)).toBe(true);
    // Postcondition: no SessionLine timers left.
    const line = (b as unknown as { sessionLine?: { pollTimer?: unknown; sweepTimer?: unknown } }).sessionLine;
    expect(line).toBeDefined();
    expect(line?.pollTimer).toBeUndefined();
    expect(line?.sweepTimer).toBeUndefined();
  });
});
// [SCOPE 165 / T037] END
