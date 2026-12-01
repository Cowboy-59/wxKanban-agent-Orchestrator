/**
 * [SCOPE 163 / T009] The bridge's room summary on K.A.I.N.'s STATUS (pull) and the immediate post
 * of a waiting question with choices while K.A.I.N. is connected (push). SPEC-163 FR-008,
 * Amendment B / DQ-14, DQ-16. DB-free, network-free: room, session, push gate, agent mode and the
 * Autopilot schedule are mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type RoomMsg = { id: string; from: string; text: string; ts: number; isAgent?: boolean; replayed?: boolean };
const room = vi.hoisted(() => ({
  handlers: undefined as undefined | { onStatus: (s: string) => void; onMessage: (m: RoomMsg) => void },
  posts: [] as string[],
}));
const sent = vi.hoisted(() => [] as string[]);
const pushes = vi.hoisted(() => ({ count: 0 }));
const list = vi.hoisted(() => ({ scopes: undefined as undefined | Array<{ num: string; title: string; stage: string }> }));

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
  gitPush: async () => {
    pushes.count += 1;
    return { ok: true, output: "" };
  },
}));
vi.mock("../../apps/remote-bridge/src/agent-mode", () => ({
  recordOverride: async () => ({ ok: true, detail: "" }),
  readyLine: (p: string) => `[bridge] ready project=${p}`,
  fetchProjectAgentSettings: async () => ({ allowRemote: true }),
}));
vi.mock("../../apps/remote-bridge/src/autopilot-schedule", () => ({
  AutopilotSchedule: class {
    async start() {}
    get isAwaitingGo() {
      return list.scopes !== undefined;
    }
    get pendingScopes() {
      return list.scopes;
    }
    confirmGo() {
      list.scopes = undefined;
      return [];
    }
  },
}));

import { RemoteBridge } from "../../apps/remote-bridge/src/bridge";
import { PUSH_LEAD, SUMMARY_HEADING } from "../../apps/remote-bridge/src/kain-forward";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// [SCOPE 163 / T009] BEGIN — test helper: a connected project-agent bridge supervised by KAIN
async function bridge(shareStatus?: boolean): Promise<RemoteBridge> {
  const b = new RemoteBridge({
    projectName: "wxKanban",
    cwd: mkdtempSync(join(tmpdir(), "wx-kain-forward-")),
    agent: { name: "PROJECT-AGENT", projectId: "p-1", mcpUrl: "https://mcp.test", mcpToken: "tok" },
    supervisor: "KAIN",
    projectAgentConfig: { mcpUrl: "https://mcp.test" } as never,
    shareStatus,
  });
  await b.run();
  room.handlers?.onStatus("connected");
  return b;
}
// [SCOPE 163 / T009] END

const kain = (text: string, replayed = false) =>
  room.handlers?.onMessage({ id: String(Math.random()), from: "Agent", text: `[KAIN] ${text}`, ts: Date.now(), isAgent: true, replayed });
const person = (text: string) => room.handlers?.onMessage({ id: String(Math.random()), from: "Andy", text, ts: Date.now() });
const tick = () => new Promise((r) => setTimeout(r, 10));
const postAs = (b: RemoteBridge, text: string) => (b as unknown as { post: (t: string) => Promise<boolean> }).post(text);
const pushPosts = () => room.posts.filter((p) => p.startsWith(PUSH_LEAD));
const SECRET = "ghp_" + "b".repeat(36);

beforeEach(() => {
  sent.length = 0;
  room.posts.length = 0;
  pushes.count = 0;
  list.scopes = undefined;
});

describe("K.A.I.N. pulls the room summary with STATUS", () => {
  it("K.A.I.N.'s STATUS reply carries the masked summary, without tool lines", async () => {
    const b = await bridge();
    await postAs(b, "Built the login page.");
    await postAs(b, "· Bash: npm test");
    await postAs(b, `Saved the key ${SECRET}`);
    kain("STATUS");
    await tick();
    const reply = room.posts.find((p) => p.includes(SUMMARY_HEADING));
    expect(reply).toBeDefined();
    expect(reply).toContain("- Built the login page.");
    expect(reply).not.toContain("npm test");
    expect(reply).not.toContain(SECRET);
  });

  it("a person's STATUS reply is unchanged: no summary", async () => {
    const b = await bridge();
    await postAs(b, "Built the login page.");
    person("STATUS");
    await tick();
    expect(room.posts.some((p) => p.includes(SUMMARY_HEADING))).toBe(false);
  });

  it("the STATUS reply to K.A.I.N. is not itself kept, so summaries never nest", async () => {
    const b = await bridge();
    await postAs(b, "One post.");
    kain("STATUS");
    await tick();
    kain("STATUS");
    await tick();
    const replies = room.posts.filter((p) => p.includes(SUMMARY_HEADING));
    expect(replies).toHaveLength(2);
    expect(replies[1].split(SUMMARY_HEADING)).toHaveLength(2);
  });

  it("sharing off: no summary", async () => {
    const b = await bridge(false);
    await postAs(b, "Built the login page.");
    kain("STATUS");
    await tick();
    expect(room.posts.some((p) => p.includes(SUMMARY_HEADING))).toBe(false);
  });
});

describe("a waiting question with choices is pushed to K.A.I.N.", () => {
  it("connected by STATUS: the push question is posted at once, and it answers nothing", async () => {
    await bridge();
    kain("STATUS");
    await tick();
    person("push");
    await tick();
    const pushed = pushPosts();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toContain("Push main to origin?");
    expect(pushed[0]).toContain("Choices: CONFIRMED / NO");
    expect(pushes.count).toBe(0);
  });

  it("connected by Session Start: the push follows too", async () => {
    await bridge();
    kain("SESSION START");
    await tick();
    person("push");
    await tick();
    expect(pushPosts()).toHaveLength(1);
  });

  it("K.A.I.N. not connected: nothing is posted for it and nothing is queued", async () => {
    await bridge();
    person("push");
    await tick();
    await tick();
    expect(room.posts.some((p) => p.includes("Do you want me to push main"))).toBe(true);
    expect(pushPosts()).toHaveLength(0);
  });

  it("a replayed STATUS does not count as connected", async () => {
    await bridge();
    kain("STATUS", true);
    await tick();
    person("push");
    await tick();
    expect(pushPosts()).toHaveLength(0);
  });

  it("sharing off: no push", async () => {
    await bridge(false);
    kain("STATUS");
    await tick();
    person("push");
    await tick();
    expect(pushPosts()).toHaveLength(0);
  });

  it("a waiting Autopilot list is pushed once with its choices, and the list still waits", async () => {
    const b = await bridge();
    kain("STATUS");
    await tick();
    list.scopes = [{ num: "200", title: "First", stage: "implementation" }];
    await postAs(b, "Autopilot list posted.");
    await postAs(b, "Another line.");
    await tick();
    const pushed = pushPosts();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toContain("Choices: go / no / skip <scope number>");
    expect(list.scopes).toBeDefined();
  });

  it("a question already in K.A.I.N.'s STATUS reply is not pushed again", async () => {
    const b = await bridge();
    list.scopes = [{ num: "200", title: "First", stage: "implementation" }];
    kain("STATUS");
    await tick();
    await postAs(b, "Another line.");
    await tick();
    expect(pushPosts()).toHaveLength(0);
  });
});
