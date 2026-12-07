/**
 * SCOPE-102 Amendment C / SPEC-102 T015 — concise mode (the default) posts no tool lines to the
 * room; after VERBOSE each tool call posts one `· <summary>` line; CONCISE stops them again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// [SCOPE 102 / T015] BEGIN — bridge tool-line tests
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
  resolveYappchattConfig: () => ({ config: {}, user: { email: "andy@wxperts.com", displayName: "KAIN" } }),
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

const session = vi.hoisted(() => ({
  handlers: undefined as undefined | { onToolUse: (name: string, summary: string) => void },
}));
vi.mock("../../apps/remote-bridge/src/session", () => ({
  BridgeSession: class {
    constructor(_o: unknown, h: typeof session.handlers) {
      session.handlers = h;
    }
    get id() {
      return "sess-1";
    }
    async start() {
      /* noop */
    }
    send() {
      /* noop */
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
  readyLine: (name: string) => `[ready] ${name}`,
  recordOverride: async () => ({ ok: true, detail: "" }),
  refreshMcpToken: async () => ({ token: "t", expiresAt: "" }),
}));

import { RemoteBridge } from "../../apps/remote-bridge/src/bridge";

const tick = () => new Promise((r) => setTimeout(r, 20));
const say = (text: string) => room.handlers?.onMessage({ id: String(Math.random()), from: "Andy", text, ts: Date.now() });
const toolLines = () => room.posts.filter((p) => p.startsWith("· "));

let cwd: string;
let bridge: RemoteBridge | undefined;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "bridge-tool-lines-"));
  room.posts.length = 0;
  session.handlers = undefined;
  bridge = undefined;
});
afterEach(async () => {
  await bridge?.shutdown();
  rmSync(cwd, { recursive: true, force: true });
});

describe("tool lines (SCOPE-102 Amendment C)", () => {
  it("concise posts none; verbose posts one per call; concise stops them again", async () => {
    bridge = new RemoteBridge({ projectName: "wxKanban", cwd });
    await bridge.run();
    room.handlers?.onStatus("connected");
    await tick();
    expect(session.handlers).toBeDefined();

    session.handlers?.onToolUse("Bash", "Bash: ls");
    session.handlers?.onToolUse("Read", "Read: a.ts");
    await tick();
    expect(toolLines()).toEqual([]);

    say("verbose");
    await tick();
    session.handlers?.onToolUse("Bash", "Bash: ls");
    await tick();
    expect(toolLines()).toEqual(["· Bash: ls"]);

    say("concise");
    await tick();
    session.handlers?.onToolUse("Bash", "Bash: pwd");
    await tick();
    expect(toolLines()).toEqual(["· Bash: ls"]);
  });
});
// [SCOPE 102 / T015] END
